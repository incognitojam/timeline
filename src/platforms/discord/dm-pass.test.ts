import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { LocalWorkGate } from "../../jobs/local-work";
import { claimNextJob, completeJob, enqueueJob } from "../../jobs/store";
import { runSourceOnce } from "../../sync/once";
import { runSyncSource } from "../../sync/run";
import { CHANNEL_TYPE, dateToSnowflake, resetDiscordRequestHoldForTests, setDiscordClientSleepForTests } from "./client";
import { discordConversationRefresh } from "./refresh";
import { discordServersSyncSource } from "./server-pass";
import { discordDmsSyncSource } from "./dm-pass";
import type { DiscordApiSyncState } from "./sync";

beforeAll(() => setDiscordClientSleepForTests(async () => {}));
afterAll(() => setDiscordClientSleepForTests(null));

const QUIET = "810000000000000001"; // a DM with nothing new
const BUSY = "810000000000000002"; // a DM with new messages
const BASE = 820000000000000000n;
const id = (n: number) => String(BASE + BigInt(n));

/** Fake Discord: the DM listing and each channel's messages, oldest first. */
function fakeDiscord(
  messages: Record<string, string[]>,
  opts: {
    group?: boolean;
    respond?: (url: URL) => Response | undefined;
    fields?: (id: string) => Record<string, unknown>;
    failAfter?: string; listing429Once?: boolean; forbidden?: string; onMessages?: () => void; on429?: () => void;
    /** Answer `after=` wrongly: pages sent oldest first, or the newest page instead of the oldest. */
    paging?: "oldest-first" | "newest-page";
    /** Answer `after=` from this id on with the newest page instead of the oldest. */
    jumpFrom?: string;
    /** Answer `before=` requests with 403. */
    forbidBefore?: boolean;
  } = {},
) {
  const calls: string[] = [];
  let listing429 = opts.listing429Once ?? false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    calls.push(url.pathname);
    const custom = opts.respond?.(url);
    if (custom) return custom;
    if (url.pathname.endsWith("/users/@me")) return Response.json({ id: "user-1", username: "alice" });
    if (url.pathname.endsWith("/users/@me/channels")) {
      if (listing429) {
        listing429 = false;
        opts.on429?.();
        return new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
      }
      return Response.json(Object.entries(messages).map(([channelId, ids]) => ({
        id: channelId,
        type: opts.group ? CHANNEL_TYPE.GROUP_DM : CHANNEL_TYPE.DM,
        last_message_id: ids.at(-1) ?? null,
        recipients: [{ id: "u2", username: "bob", global_name: "Bob" }],
      })));
    }
    const channelId = url.pathname.match(/\/channels\/(\d+)\/messages$/)?.[1];
    const ids = channelId ? messages[channelId] : undefined;
    if (channelId && channelId === opts.forbidden) return new Response("{}", { status: 403 });
    if (channelId && ids) {
      opts.onMessages?.();
      const after = BigInt(url.searchParams.get("after") ?? "0");
      if (opts.failAfter && after >= BigInt(opts.failAfter)) return new Response("{}", { status: 400 });
      const before = url.searchParams.get("before");
      if (before && opts.forbidBefore) return new Response("{}", { status: 403 });
      const newer = ids.filter((m) => BigInt(m) > after);
      const page = before
        ? ids.filter((m) => BigInt(m) < BigInt(before)).slice(-Number(url.searchParams.get("limit")))
        : opts.paging === "newest-page" || (opts.jumpFrom && after >= BigInt(opts.jumpFrom)) ? newer.slice(-100) : newer.slice(0, 100);
      // Discord returns a page newest first.
      return Response.json((opts.paging === "oldest-first" ? page : page.reverse()).map((m) => ({ ...message(m, channelId), ...opts.fields?.(m) })));
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return calls;
}

function message(messageId: string, channelId: string) {
  return {
    id: messageId, type: 0, flags: 0, content: "hi", channel_id: channelId,
    author: { id: "u2", username: "bob", global_name: "Bob", discriminator: "0", avatar: null },
    timestamp: "2026-06-22T12:00:00.000Z", edited_timestamp: null, tts: false, mention_everyone: false,
    mentions: [], mention_roles: [], attachments: [], embeds: [], reactions: [], pinned: false,
  };
}

function discordState(channelCursors: Record<string, string>): DiscordApiSyncState {
  return {
    userId: "user-1", username: "alice", channelCursors, guildSparseCursors: {},
    threadsDiscoveredGuilds: [], knownDMChannelIds: Object.keys(channelCursors), backfilledDMChannelIds: [],
  };
}

const cursors = () => getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")?.channelCursors;
const messageFetches = (calls: string[]) => calls.filter((path) => path.endsWith("/messages"));

function storedIds(): string[] {
  const db = getDb();
  initDb(db);
  const rows = db.prepare("SELECT source_id FROM events WHERE source = 'discord' ORDER BY source_id").all() as { source_id: string }[];
  db.close();
  return rows.map((row) => row.source_id);
}

const originalFetch = globalThis.fetch;
const originalToken = process.env.DISCORD_TOKEN;

beforeEach(() => {
  // A fresh token makes each test's first pass check the account again.
  process.env.DISCORD_TOKEN = `token-${randomUUID()}`;
  const appDb = getAppStateDb();
  deleteSyncState(appDb, "discord-api");
  deleteSyncState(appDb, "discord-dms");
  appDb.prepare("DELETE FROM sync_log WHERE source = 'discord-dms'").run();
  appDb.prepare("DELETE FROM jobs WHERE source IN ('discord', 'discord-dms')").run();
  const db = getDb();
  initDb(db);
  db.prepare("DELETE FROM events WHERE source = 'discord'").run();
  db.close();
});

afterEach(() => {
  resetDiscordRequestHoldForTests();
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.DISCORD_TOKEN;
  else process.env.DISCORD_TOKEN = originalToken;
  setSystemTime();
});

describe("Discord DM pass", () => {
  test("fetches only the DMs whose last message moved, then idles on one request", async () => {
    const calls = fakeDiscord({ [QUIET]: [id(1)], [BUSY]: [id(2), id(3), id(4)] });

    const first = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [QUIET]: id(1), [BUSY]: id(2) }) } });

    expect(first.result).toMatchObject({ success: true, eventsAdded: 2 });
    expect(messageFetches(calls)).toEqual([`/api/v10/channels/${BUSY}/messages`]);
    expect(storedIds()).toEqual([id(3), id(4)]);
    expect(cursors()).toEqual({ [QUIET]: id(1), [BUSY]: id(4) });

    calls.length = 0;
    const idle = await runSourceOnce("discord-dms");
    expect(idle.result).toMatchObject({ skipped: true, metadata: { skipReason: "No new or changed DM messages", requests: 1 } });
    expect(calls).toEqual(["/api/v10/users/@me/channels"]);
  });

  describe("recent messages", () => {
    const now = Date.parse("2026-06-22T12:00:00Z");
    const recent = (ageMs: number) => dateToSnowflake(new Date(now - ageMs));
    const first = recent(10_000);
    const second = recent(5_000);
    const options = { verbose: false, intervalMs: 120_000, config: { sources: {} } };
    const pass = () => discordDmsSyncSource.sync(options);

    beforeEach(() => {
      setSystemTime(new Date(now));
      setSyncState(getAppStateDb(), "discord-api", discordState({ [BUSY]: id(1) }));
    });

    test("adds and removes reactions without a new DM, and does no local work when unchanged", async () => {
      let reacted = false;
      const calls = fakeDiscord({ [BUSY]: [first] }, {
        fields: () => ({ reactions: reacted ? [{ emoji: { id: null, name: "👍" }, count: 1 }] : [] }),
        respond: url => url.pathname.includes("/reactions/") ? Response.json([{ id: "u3", username: "carol" }]) : undefined,
      });
      expect(await pass()).toMatchObject({ eventsAdded: 1 });
      using db = getDb();
      const reactions = db.query("SELECT raw_data -> '$.reactions' FROM events WHERE source_id = ?");
      reacted = true;
      calls.length = 0;
      expect(await pass()).toMatchObject({ eventsAdded: 0, eventsUpdated: 1 });
      expect(JSON.parse(String(reactions.values(first)[0][0]))).toMatchObject([{ count: 1, users: [{ id: "u3" }] }]);
      expect(messageFetches(calls)).toHaveLength(1);
      expect(calls.filter(c => c.includes("/reactions/"))).toHaveLength(1);

      const gate = new LocalWorkGate();
      using run = spyOn(gate, "run");
      const version = db.query("PRAGMA data_version");
      const before = version.get();
      calls.length = 0;
      const appDb = getAppStateDb();
      const scheduled = () => runSyncSource({ ...options, appDb, source: discordDmsSyncSource, scheduled: true, localWork: gate });
      expect((await scheduled()).result).toMatchObject({ skipped: true, eventsUpdated: 0 });
      expect(version.get()).toEqual(before);
      expect(run).not.toHaveBeenCalled();
      expect(messageFetches(calls)).toHaveLength(1);
      expect(calls.some(c => c.includes("/reactions/"))).toBe(false);

      await scheduled();
      reacted = false;
      expect((await scheduled()).result).toMatchObject({ eventsAdded: 0, eventsUpdated: 1 });
      expect(appDb.query("SELECT skipped, repeat_count, events_updated FROM sync_log WHERE source='discord-dms' ORDER BY id").all())
        .toEqual([{ skipped: 1, repeat_count: 2, events_updated: 0 }, { skipped: 0, repeat_count: null, events_updated: 1 }]);
      expect(reactions.values(first)).toEqual([["[]"]]);
      expect(calls.some(c => c.includes("/reactions/"))).toBe(false);
      expect(cursors()?.[BUSY]).toBe(first);
      expect(db.query(`SELECT tier FROM discord_reaction_observations o JOIN events e ON e.id=o.event_id
        WHERE e.source_id=?`).all(first)).toEqual([]);
    });

    test("stores new group messages before rechecking edits and polls", async () => {
      const ids = [first];
      let results = true;
      const calls = fakeDiscord({ [BUSY]: ids }, {
        group: true,
        fields: m => m === first ? {
          content: ids.length === 1 ? "before" : "after",
          poll: { question: { text: "Ready?" }, answers: [], results: results ? { answer_counts: [{ id: 1, count: ids.length }] } : undefined },
        } : {},
      });
      expect(await pass()).toMatchObject({ eventsAdded: 1 });
      ids.push(second);
      calls.length = 0;
      expect(await pass()).toMatchObject({ eventsAdded: 1, eventsUpdated: 1 });
      expect(messageFetches(calls)).toHaveLength(2);
      expect(cursors()?.[BUSY]).toBe(second);
      using db = getDb();
      expect(db.query(`SELECT e.content, e.raw_data ->> '$.poll.results.answer_counts[0].count' AS votes,
        v.raw_data ->> '$.content' AS original FROM events e JOIN event_versions v ON v.event_id=e.id
        WHERE e.source_id=?`).all(first)).toEqual([{ content: "after", votes: 2, original: "before" }]);
      results = false;
      expect(await pass()).toMatchObject({ skipped: true, eventsUpdated: 0 });
      expect(db.query("SELECT raw_data ->> '$.poll.results.answer_counts[0].count' FROM events WHERE source_id=?").values(first)).toEqual([[2]]);
    });

    test("only rechecks below the 20 minute boundary", async () => {
      const window = 20 * 60_000;
      const calls = fakeDiscord({ [BUSY]: [recent(window - 1)], [QUIET]: [recent(window + 1)] });
      await pass();
      calls.length = 0;
      await pass();
      expect(messageFetches(calls)).toEqual([`/api/v10/channels/${BUSY}/messages`]);
      setSystemTime(new Date(now + 1));
      calls.length = 0;
      await pass();
      expect(messageFetches(calls)).toEqual([]);
    });

    test("rechecks the past week without treating missing legacy flags as an edit", async () => {
      const old = recent(8 * 86_400_000);
      const hours = recent(3 * 3_600_000);
      const messages = { [BUSY]: [old, hours, first] };
      fakeDiscord(messages);
      expect(await pass()).toMatchObject({ eventsAdded: 3 });
      using db = getDb();
      db.run("UPDATE events SET raw_data=json_remove(raw_data, '$.flags') WHERE source_id=?", [first]);
      fakeDiscord(messages, { fields: id => id === first ? {} : { content: "edited" } });
      expect(await pass()).toMatchObject({ eventsUpdated: 1 });
      expect(db.query("SELECT content FROM events WHERE source='discord' ORDER BY source_id").values()).toEqual([["hi"], ["edited"], ["hi"]]);
    });

    const thumbs = { emoji: { id: null, name: "👍" }, count: 1 };
    const heart = { emoji: { id: "123", name: "heart" }, count: 1 };

    test.each([404, 418])("failed author lookup (%i) keeps edits and retries every emoji, including unchanged counts", async status => {
      const messages = { [BUSY]: [first, second] };
      fakeDiscord(messages, {
        fields: id => id === first ? { reactions: [thumbs] } : {},
        respond: url => url.pathname.includes("/reactions/") ? Response.json([{ id: "u3", username: "carol" }]) : undefined,
      });
      await pass();
      let fail = true;
      const calls = fakeDiscord(messages, {
        fields: id => ({ content: "edited", reactions: id === first ? [thumbs, heart] : [] }),
        respond: url => {
          if (!url.pathname.includes("/reactions/")) return;
          if (fail && url.pathname.includes("heart")) return new Response("{}", { status });
          return Response.json([{ id: "u4", username: "dee" }]);
        },
      });
      expect(await pass()).toMatchObject({ eventsUpdated: 2 });
      using db = getDb();
      const authors = db.query(`SELECT json_array_length(raw_data, '$.reactions'), raw_data ->> '$.reactions[0].users[0].id'
        FROM events WHERE source_id=?`);
      expect(authors.values(first)).toEqual([[1, "u3"]]);
      expect(db.query("SELECT content FROM events WHERE source='discord'").values()).toEqual([["edited"], ["edited"]]);
      fail = false;
      calls.length = 0;
      expect(await pass()).toMatchObject({ eventsUpdated: 1 });
      expect(calls.filter(c => c.includes("/reactions/"))).toHaveLength(2);
      expect(authors.values(first)).toEqual([[2, "u4"]]);
    });

    test("an empty page proves nothing and only confirmed omissions are marked deleted", async () => {
      let mode = "initial";
      const calls = fakeDiscord({ [BUSY]: [first, second] }, {
        respond: url => {
          if (!url.pathname.endsWith("/messages") || mode === "initial") return;
          if (mode === "empty") return Response.json([]);
          if (url.searchParams.get("around") === second) return Response.json(mode === "present" ? [message(second, BUSY)] : []);
          return Response.json([message(first, BUSY)]);
        },
      });
      await pass();
      using db = getDb();
      const deleted = db.query("SELECT source_id FROM events WHERE source='discord' AND source_deleted_observed_at IS NOT NULL");
      for (mode of ["empty", "present", "missing"]) {
        calls.length = 0;
        expect((await pass()).eventsUpdated).toBe(mode === "missing" ? 1 : 0);
        expect(messageFetches(calls)).toHaveLength(mode === "empty" ? 1 : 2);
        expect(deleted.values()).toEqual(mode === "missing" ? [[second]] : []);
      }
      expect(cursors()?.[BUSY]).toBe(second);
    });

    test("catches up first, then rechecks only the covered rows even if the page fills up", async () => {
      const ids = Array.from({ length: 110 }, (_, i) => recent(1000 - i));
      const start = ids[60];
      const calls = fakeDiscord({ [BUSY]: ids }, {
        respond: url => {
          if (url.searchParams.get("after") !== String(BigInt(start) - 1n)) return;
          // An edit and 99 messages Timeline hasn't stored. The page ends before ids[61].
          return Response.json(Array.from({ length: 100 }, (_, i) => ({
            ...message(String(BigInt(start) + BigInt(i)), BUSY), content: "edited",
          })).reverse());
        },
      });
      expect(await pass()).toMatchObject({ eventsAdded: 110, eventsUpdated: 1 });
      expect(storedIds()).toEqual(ids);
      expect(cursors()?.[BUSY]).toBe(ids.at(-1));
      // Two pages of new messages, one continuity check, one recheck.
      expect(messageFetches(calls)).toHaveLength(4);
    });

    test("a deleted newest message advances the new-message cursor even when the recheck finds an edit", async () => {
      fakeDiscord({ [BUSY]: [first] });
      await pass();
      fakeDiscord({ [BUSY]: [first, second] }, {
        respond: url => {
          if (url.searchParams.get("after") === first) return Response.json([]);
          if (url.searchParams.has("after")) return Response.json([{ ...message(first, BUSY), content: "edited" }]);
        },
      });
      expect(await pass()).toMatchObject({ eventsAdded: 0, eventsUpdated: 1 });
      expect(storedIds()).toEqual([first]);
      expect(cursors()?.[BUSY]).toBe(second);
    });

    test.each([404, 400])("a failed deletion confirmation (%i) leaves other updates intact", async status => {
      fakeDiscord({ [BUSY]: [first, second] });
      await pass();
      fakeDiscord({ [BUSY]: [first, second] }, {
        respond: url => {
          if (url.searchParams.has("around")) return new Response("{}", { status });
          if (url.searchParams.has("after")) return Response.json([{ ...message(first, BUSY), content: "edited" }]);
        },
      });
      expect(await pass()).toMatchObject({ eventsUpdated: 1 });
      using db = getDb();
      expect(db.query("SELECT content FROM events WHERE source='discord' AND source_deleted_observed_at IS NULL ORDER BY source_id").values())
        .toEqual([["edited"], ["hi"]]);
    });

    test("a failed page ends the recheck and saves earlier changes", async () => {
      const third = "810000000000000003";
      const messages = { [BUSY]: [first], [QUIET]: [second], [third]: [recent(1000)] };
      fakeDiscord(messages);
      await pass();
      const calls = fakeDiscord(messages, {
        respond: url => url.pathname.endsWith(`/${QUIET}/messages`) ? new Response("{}", { status: 503 }) : undefined,
        fields: () => ({ content: "edited" }),
      });
      expect(await pass()).toMatchObject({ success: true, eventsUpdated: 1 });
      expect(messageFetches(calls).some(path => path.includes(third))).toBe(false);
      using db = getDb();
      expect(db.query("SELECT content FROM events WHERE source='discord' ORDER BY source_id").values()).toEqual([["edited"], ["hi"], ["hi"]]);
    });

    test("takes the gate once and holds the write lock before comparing each DM", async () => {
      const messages = { [BUSY]: [first], [QUIET]: [second] };
      fakeDiscord(messages);
      await pass();
      fakeDiscord(messages, { fields: () => ({ content: "edited" }) });
      const gate = new LocalWorkGate();
      using run = spyOn(gate, "run");
      using other = getDb();
      other.exec("PRAGMA busy_timeout=0");
      const { query } = Database.prototype;
      let comparisons = 0;
      using reads = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
        if (this.inTransaction && this.filename === other.filename) {
          expect(() => other.exec("BEGIN IMMEDIATE; ROLLBACK")).toThrow(/locked|busy/i);
          comparisons++;
        }
        return query.call(this, sql);
      } as typeof query);
      expect(await discordDmsSyncSource.sync({ ...options, localWork: gate })).toMatchObject({ eventsUpdated: 2 });
      expect(run).toHaveBeenCalledTimes(1);
      expect(comparisons).toBeGreaterThanOrEqual(2);
    });

    test.each(["confirmation", "author"])("a 403 during %s lookup stops requests for that DM without blocking new messages", async step => {
      const ids = [first, second, recent(3000)];
      fakeDiscord({ [BUSY]: ids });
      await pass();
      const calls = fakeDiscord({ [BUSY]: ids }, {
        respond: url => {
          if (url.searchParams.has("around") || url.pathname.includes("/reactions/")) return new Response("{}", { status: 403 });
          if (step === "confirmation" && url.searchParams.has("after")) return Response.json([{ ...message(first, BUSY), reactions: [thumbs] }]);
        },
        fields: () => ({ reactions: [thumbs, heart] }),
      });
      expect(await pass()).toMatchObject({ eventsUpdated: 0 });
      expect(calls.filter(c => c.includes("/messages"))).toHaveLength(2);
      ids.push(recent(1000));
      fakeDiscord({ [BUSY]: ids });
      expect(await pass()).toMatchObject({ eventsAdded: 1 });
    });

    test.each(["page", "author"])("a full sync starting during %s retrieval stops lookups and discards every pending change", async step => {
      const messages = { [QUIET]: [recent(7000)], [BUSY]: [first, second] };
      fakeDiscord(messages);
      await pass();
      const job = enqueueJob({ kind: "sync", source: "discord" });
      const calls = fakeDiscord(messages, {
        fields: id => id === messages[QUIET][0] ? { content: "edited" } : { content: "edited", reactions: [thumbs, heart] },
        respond: url => {
          if (step === "page" ? !url.pathname.endsWith(`/${BUSY}/messages`) : !url.pathname.includes("/reactions/")) return;
          claimNextJob({ workerId: "test", leaseMs: 60_000, syncSource: "discord" });
          if (step === "page") return Response.json([{ ...message(first, BUSY), content: "edited" }]);
          return Response.json([{ id: "u3", username: "carol" }]);
        },
      });
      expect(await pass()).toMatchObject({ skipped: true, eventsUpdated: 0 });
      expect(messageFetches(calls)).toHaveLength(2);
      expect(calls.filter(c => c.includes("/reactions/"))).toHaveLength(step === "page" ? 0 : 1);
      using db = getDb();
      expect(db.query("SELECT DISTINCT content FROM events WHERE source='discord'").values()).toEqual([["hi"]]);
      completeJob(job.jobId, null);
    });

    test("an outage during author lookups costs one series of retries and keeps the edits", async () => {
      fakeDiscord({ [BUSY]: [first, second] });
      await pass();
      const calls = fakeDiscord({ [BUSY]: [first, second] }, {
        fields: () => ({ content: "edited", reactions: [thumbs] }),
        respond: url => url.pathname.includes("/reactions/") ? new Response("{}", { status: 503 }) : undefined,
      });
      expect(await pass()).toMatchObject({ success: true, eventsUpdated: 2 });
      expect(new Set(calls.filter(c => c.includes("/reactions/"))).size).toBe(1);
      using db = getDb();
      expect(db.query("SELECT DISTINCT content, raw_data ->> '$.reactions' FROM events WHERE source='discord'").values()).toEqual([["edited", "[]"]]);
    });

    async function passBehindWriter(write: () => void) {
      const gate = new LocalWorkGate();
      const waiting = Promise.withResolvers<void>();
      const writer = gate.run(async () => {
        await waiting.promise;
        write();
      });
      const run = gate.run.bind(gate);
      using queued = spyOn(gate, "run").mockImplementation((work, signal) => {
        waiting.resolve();
        return run(work, signal);
      });
      try {
        const result = await discordDmsSyncSource.sync({ ...options, localWork: gate });
        expect(queued).toHaveBeenCalled();
        return result;
      } finally {
        waiting.resolve();
        await writer;
      }
    }

    test("stores new messages and reactions after another source writes while the pass waits", async () => {
      fakeDiscord({ [BUSY]: [first] });
      await pass();
      const calls = fakeDiscord({ [BUSY]: [first, second] }, {
        fields: m => m === first ? { reactions: [{ emoji: { id: null, name: "👍" }, count: 1 }] } : {},
        respond: url => url.pathname.includes("/reactions/") ? Response.json([{ id: "u3", username: "carol" }]) : undefined,
      });
      using db = getDb();
      const result = await passBehindWriter(() => {
        const inserted = db.run("INSERT INTO events (source, type, raw_data) VALUES ('spotify', 'listen', '{}')");
        db.run("DELETE FROM events WHERE id=?", [inserted.lastInsertRowid]);
      });
      expect(result).toMatchObject({ eventsAdded: 1, eventsUpdated: 1 });
      expect(storedIds()).toEqual([first, second]);
      expect(cursors()?.[BUSY]).toBe(second);
      expect(db.query("SELECT raw_data ->> '$.reactions[0].users[0].id' FROM events WHERE source_id=?").values(first)).toEqual([["u3"]]);
      expect(messageFetches(calls)).toHaveLength(2);
      expect(calls.filter(c => c.includes("/reactions/"))).toHaveLength(1);
    });

    test("a newer edit stored while the pass waits wins over the fetched edit", async () => {
      fakeDiscord({ [BUSY]: [first] });
      await pass();
      fakeDiscord({ [BUSY]: [first] }, {
        fields: () => ({ content: "intermediate edit", edited_timestamp: "2026-06-22T11:59:55Z" }),
      });
      using db = getDb();
      const result = await passBehindWriter(() => {
        db.run(`UPDATE events SET raw_data=json_set(raw_data, '$.content', 'newer edit',
          '$.edited_timestamp', '2026-06-22T11:59:58Z') WHERE source_id=?`, [first]);
      });
      expect(result).toMatchObject({ skipped: true, eventsUpdated: 0 });
      expect(db.query("SELECT raw_data ->> '$.content' FROM events WHERE source_id=?").values(first)).toEqual([["newer edit"]]);
    });

    test("a 403 then a 429 during rechecks preserve new messages and cursors without blocking the DM", async () => {
      const calls = fakeDiscord({ [BUSY]: [first], [QUIET]: [second] }, {
        respond: url => {
          const after = url.searchParams.get("after");
          if (after === String(BigInt(first) - 1n)) return new Response("{}", { status: 403 });
          if (after === String(BigInt(second) - 1n)) return new Response("{}", { status: 429, headers: { "Retry-After": "1" } });
        },
      });
      expect(await pass()).toMatchObject({ success: false, eventsAdded: 2, error: expect.stringContaining("HTTP 429") });
      expect(storedIds()).toEqual([first, second]);
      expect(cursors()).toEqual({ [BUSY]: first, [QUIET]: second });
      expect(getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")?.forbiddenChannelIds?.[BUSY]).toBeUndefined();
      setSystemTime(new Date(now + 2000));
      calls.length = 0;
      expect(await pass()).toMatchObject({ skipped: true, metadata: { skipReason: expect.stringContaining("Backing off") } });
      expect(calls).toEqual([]);
      expect(cursors()?.[BUSY]).toBe(first);
    });

    test("a full sync starting during the listing prevents the recheck", async () => {
      fakeDiscord({ [BUSY]: [first] });
      await pass();
      const job = enqueueJob({ kind: "sync", source: "discord" });
      const calls = fakeDiscord({ [BUSY]: [first] }, {
        respond: url => {
          if (url.pathname.endsWith("/users/@me/channels")) claimNextJob({ workerId: "test", leaseMs: 60_000, syncSource: "discord" });
          return undefined;
        },
      });
      expect(await pass()).toMatchObject({ skipped: true });
      expect(messageFetches(calls)).toEqual([]);
      completeJob(job.jobId, null);
    });
  });

  test("a pass that fails part-way keeps each cursor at its last stored message, then backs off", async () => {
    const base = BigInt(dateToSnowflake(new Date()));
    const ids = Array.from({ length: 150 }, (_, i) => String(base + BigInt(i)));
    // The second page fails: only the first 100 messages are stored.
    const calls = fakeDiscord({ [BUSY]: ids }, { failAfter: ids[99] });

    const failed = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(1) }) } });

    expect(failed.result).toMatchObject({ success: false, error: "Failed to fetch messages: 400", eventsAdded: 100 });
    expect(storedIds()).toEqual(ids.slice(0, 100));
    expect(cursors()?.[BUSY]).toBe(ids[99]);
    expect(messageFetches(calls)).toHaveLength(3); // Two pages and the continuity check, no recheck.

    calls.length = 0;
    const next = await runSourceOnce("discord-dms");
    expect(next.result).toMatchObject({ skipped: true, metadata: { skipReason: "Backing off after a failed or rate-limited pass" } });
    expect(calls).toEqual([]);
  });

  test.each([
    ["oldest-first", [id(3), id(4)], `expected newest first, saw ${id(3)} before ${id(4)}`],
    ["newest-page", Array.from({ length: 150 }, (_, i) => id(10 + i)), `saw a page starting at ${id(60)} with ${id(59)} skipped`],
  ] as const)("fails without storing anything when Discord pages %s", async (paging, ids, problem) => {
    const calls = fakeDiscord({ [QUIET]: [id(1)], [BUSY]: [...ids] }, { paging });

    const run = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [QUIET]: id(0), [BUSY]: id(2) }) } });

    expect(run.result?.success).toBe(false);
    expect(run.result?.error).toStartWith(`discord-dms: Discord paged channel ${BUSY} after ${id(2)} out of order: `);
    expect(run.result?.error).toEndWith(problem);
    // QUIET came first in the listing and paged correctly, so it was stored.
    expect(storedIds()).toEqual([id(1)]);
    expect(cursors()).toEqual({ [QUIET]: id(1), [BUSY]: id(2) });
    expect(messageFetches(calls)).toHaveLength(paging === "newest-page" ? 3 : 2);
  });

  test("checks every full page, so a later page that jumps ahead stores nothing", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => id(10 + i));
    // The first page is right; the second skips ids[100] to ids[149].
    const calls = fakeDiscord({ [BUSY]: ids }, { jumpFrom: ids[99] });

    const run = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(2) }) } });

    expect(run.result).toMatchObject({
      success: false,
      eventsAdded: 100,
      error: `discord-dms: Discord paged channel ${BUSY} after ${ids[99]} out of order: expected the oldest messages after ${ids[99]} first, saw a page starting at ${ids[150]} with ${ids[149]} skipped`,
    });
    expect(storedIds()).toEqual(ids.slice(0, 100));
    expect(cursors()?.[BUSY]).toBe(ids[99]);
    // Two pages, each followed by its check.
    expect(messageFetches(calls)).toHaveLength(4);
  });

  test("fails without storing anything when the paging check itself is refused", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => id(10 + i));
    fakeDiscord({ [BUSY]: ids }, { forbidBefore: true });

    const run = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(2) }) } });

    expect(run.result).toMatchObject({ success: false, error: `Failed to fetch the message before ${id(10)}: 403` });
    expect(storedIds()).toEqual([]);
    expect(cursors()?.[BUSY]).toBe(id(2));
  });

  test("a rejected DM listing stops later passes, a full sync and a conversation refresh", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return calls.length === 1 ? Response.json({ id: "user-1", username: "alice" }) : new Response(null, { status: 401 });
    }) as unknown as typeof fetch;
    const state = { "discord-api": discordState({ [QUIET]: id(1) }) };
    const first = await runSourceOnce("discord-dms", { state });
    expect(first.result).toMatchObject({ success: false, error: expect.stringContaining("HTTP 401") });
    const options = { config: { sources: {} }, intervalMs: 120_000, verbose: false };
    const target = { account: "user-1", conversationId: QUIET };
    for (const run of [
      (await runSourceOnce("discord-dms")).result,
      (await runSourceOnce("discord")).result,
      await discordServersSyncSource.sync(options),
      await discordConversationRefresh.run(target, options),
    ]) {
      expect(run).toMatchObject({ success: false, error: expect.stringContaining("HTTP 401") });
    }
    expect(calls).toHaveLength(2);
    expect(cursors()?.[QUIET]).toBe(id(1));
  });

  test("a 429 defers other jobs and the DM pass keeps its own back-off", async () => {
    const calls = fakeDiscord({ [QUIET]: [id(1)] }, { listing429Once: true });
    setSystemTime(new Date("2026-07-01T00:00:00Z"));
    const report = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [QUIET]: id(1) }) } });
    expect(report.result).toMatchObject({ success: false, error: expect.stringContaining("HTTP 429") });
    expect(calls).toHaveLength(2);
    const backoff = getSyncState<{ failures: number; retryAt: string }>(getAppStateDb(), "discord-dms");
    expect(backoff?.failures).toBe(1);

    calls.length = 0;
    expect((await runSourceOnce("discord")).cannotSync).toContain("rate limited");
    expect(await discordServersSyncSource.canSync()).toContain("rate limited");
    setSystemTime(new Date(Date.now() + 1000));
    expect((await runSourceOnce("discord-dms")).result?.metadata?.skipReason).toBe("Backing off after a failed or rate-limited pass");
    expect(calls).toEqual([]);

    setSystemTime(new Date(Date.parse(backoff?.retryAt ?? "") + 1000));
    expect((await runSourceOnce("discord-dms")).result?.metadata?.skipReason).toBe("No new or changed DM messages");
    expect(getSyncState(getAppStateDb(), "discord-dms")).toBeNull();
  });

  test("saves only its own changes, keeping state another process saved during the pass", async () => {
    const appDb = getAppStateDb();
    fakeDiscord({ [BUSY]: [id(2), id(3)] }, {
      onMessages: () => {
        const latest = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
        if (latest) setSyncState(appDb, "discord-api", { ...latest, guildSparseCursors: { g1: id(99) } });
      },
    });

    await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(2) }) } });

    const saved = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
    expect(saved?.guildSparseCursors).toEqual({ g1: id(99) });
    expect(saved?.channelCursors[BUSY]).toBe(id(3));
  });

  test("stops asking for a DM that answers 403", async () => {
    const calls = fakeDiscord({ [BUSY]: [id(2), id(3)] }, { forbidden: BUSY });
    await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(2) }) } });
    expect(messageFetches(calls)).toHaveLength(1);

    calls.length = 0;
    const next = await runSourceOnce("discord-dms");
    expect(next.result?.metadata?.skipReason).toBe("No new or changed DM messages");
    expect(messageFetches(calls)).toEqual([]);
  });

  test("remembers every new DM even when fetching the first one fails", async () => {
    // The full sync needs the ids to find a DM closed before the next pass.
    fakeDiscord({ [BUSY]: [id(3)], [QUIET]: [id(4)] }, { failAfter: "0" });
    const run = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({}) } });
    expect(run.result).toMatchObject({ success: false, eventsAdded: 0 });
    const state = getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api");
    expect(state?.knownDMChannelIds.sort()).toEqual([BUSY, QUIET].sort());
  });

  test("a DM whose newest message was deleted goes quiet after one fetch", async () => {
    // The listing still names id(3), but only id(2), already stored, exists.
    const calls = fakeDiscord({ [BUSY]: [id(2), id(3)] });
    const listing = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).includes(`/channels/${BUSY}/messages`) ? Response.json([]) : listing(input)) as typeof fetch;

    const first = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(2) }) } });
    expect(first.result?.metadata?.skipReason).toBe("No new or changed DM messages");
    expect(cursors()?.[BUSY]).toBe(id(3));

    calls.length = 0;
    await runSourceOnce("discord-dms");
    expect(calls).toEqual(["/api/v10/users/@me/channels"]);
  });

  test("a cancelled pass keeps the back-off count", async () => {
    fakeDiscord({ [QUIET]: [id(1)] });
    const appDb = getAppStateDb();
    const retryAt = new Date(Date.now() - 1000).toISOString();
    const controller = new AbortController();
    controller.abort();

    await runSourceOnce("discord-dms", {
      signal: controller.signal,
      state: { "discord-api": discordState({ [QUIET]: id(1) }), "discord-dms": { failures: 2, retryAt } },
    });

    expect(getSyncState<{ failures: number; retryAt: string }>(appDb, "discord-dms")).toEqual({ failures: 2, retryAt });
  });

  test("backs off after a 429 even when the pass was cancelled on receipt", async () => {
    const controller = new AbortController();
    fakeDiscord({ [QUIET]: [id(1)] }, { listing429Once: true, on429: () => controller.abort() });

    const report = await runSourceOnce("discord-dms", {
      signal: controller.signal, state: { "discord-api": discordState({ [QUIET]: id(1) }) },
    });

    expect(report.result?.metadata).toMatchObject({ cancelled: true, rateLimit429Count: 1 });
    expect(getSyncState<{ failures: number }>(getAppStateDb(), "discord-dms")?.failures).toBe(1);
  });

  test("skips its tick while a full Discord sync job is running", async () => {
    const calls = fakeDiscord({ [BUSY]: [id(2), id(3)] });
    const job = enqueueJob({ kind: "sync", source: "discord" });
    expect(claimNextJob({ workerId: "test", leaseMs: 60_000, syncSource: "discord" })?.id).toBe(job.jobId);

    const report = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(2) }) } });

    expect(report.result?.metadata?.skipReason).toBe("A full Discord sync is running");
    expect(calls).toEqual([]);
    completeJob(job.jobId, null);
  });

  test("does not take a running conversation refresh for a full sync", async () => {
    fakeDiscord({ [BUSY]: [id(2), id(3)] });
    const job = enqueueJob({ kind: "sync", source: "discord", payload: { refresh: { account: "user-1", conversationId: QUIET } } });
    expect(claimNextJob({ workerId: "test", leaseMs: 60_000, syncSource: "discord" })?.id).toBe(job.jobId);

    const report = await runSourceOnce("discord-dms", { state: { "discord-api": discordState({ [BUSY]: id(2) }) } });

    expect(report.result).toMatchObject({ success: true, eventsAdded: 1 });
    completeJob(job.jobId, null);
  });

  test("waits for local work, then reads the cursors a full sync advanced meanwhile", async () => {
    const calls = fakeDiscord({ [BUSY]: [id(2), id(3)] });
    await runSourceOnce("discord-dms", { dryRun: true, state: { "discord-api": discordState({ [BUSY]: id(2) }) } });

    // A serial job (here standing in for the full sync) holds local work.
    const gate = new LocalWorkGate();
    const release = Promise.withResolvers<void>();
    const serialJob = gate.run(() => release.promise);
    const pass = discordDmsSyncSource.sync({
      verbose: false, intervalMs: 120_000, localWork: gate, config: { sources: {} },
    });
    while (!calls.includes("/api/v10/users/@me/channels")) await Bun.sleep(1);
    await Bun.sleep(10);
    expect(messageFetches(calls)).toEqual([]);

    // That job stores the new message and moves the cursor before it ends.
    getAppStateDb().prepare("UPDATE sync_state SET state = ? WHERE source = 'discord-api'")
      .run(JSON.stringify(discordState({ [BUSY]: id(3) })));
    release.resolve();
    await serialJob;

    expect((await pass).metadata?.skipReason).toBe("No new or changed DM messages");
    expect(messageFetches(calls)).toEqual([]);
    expect(cursors()?.[BUSY]).toBe(id(3));
  });

  test("repeated idle scheduled passes fold into one sync_log row", async () => {
    fakeDiscord({ [QUIET]: [id(1)] });
    await runSourceOnce("discord-dms", { dryRun: true, state: { "discord-api": discordState({ [QUIET]: id(1) }) } });
    const appDb = getAppStateDb();
    for (let i = 0; i < 3; i++) {
      await runSyncSource({
        appDb, source: discordDmsSyncSource, config: { sources: {} }, intervalMs: 120_000, scheduled: true,
      });
    }
    const rows = appDb.prepare("SELECT skipped, repeat_count FROM sync_log WHERE source = 'discord-dms'").all();
    expect(rows).toEqual([{ skipped: 1, repeat_count: 3 }]);
  });
});
