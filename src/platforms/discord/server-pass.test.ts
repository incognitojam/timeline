// The fast-pass core (back-off, paging checks, cursors, local work) is tested
// through the DM pass in dm-pass.test.ts; these tests cover what the server pass lists.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { randomUUID } from "crypto";
import { deleteSyncState, getAppStateDb, getSyncState } from "../../db/app-state";
import { wrapDatabase } from "../../db/pool";
import * as schema from "../../db/schema";
import { getDb, initDb } from "../../db/schema";
import { upsertSyncSourcePatch } from "../../sync/config";
import { runSourceOnce } from "../../sync/once";
import { CHANNEL_TYPE, dateToSnowflake, resetDiscordRequestHoldForTests, setDiscordClientSleepForTests } from "./client";
import { subscriptionSource } from "./refresh";
import { resetThreadSearchesForTests } from "./server-pass";
import { type DiscordApiSyncState, discordSyncSource } from "./sync";

beforeAll(() => setDiscordClientSleepForTests(async () => {}));
afterAll(() => setDiscordClientSleepForTests(null));

const FREQUENT = "700000000000000001";
const LISTED = "700000000000000002"; // frequent, with a channel list
const NORMAL = "700000000000000003";
const SPARSE = "700000000000000004"; // frequent in its settings, but sparse
const CATEGORY = "710000000000000000";
const BUSY = "710000000000000001";
const QUIET = "710000000000000002";
const EXCLUDED = "710000000000000003";
const UNCOLLECTED = "710000000000000004"; // no cursor yet: the full sync collects it first
const LISTED_BUSY = "710000000000000005";
const UNLISTED = "710000000000000006";
const SPARSE_CHANNEL = "710000000000000007";
const OLD = "720000000000000001";
const NEW = "720000000000000002";
const NEWER = "720000000000000003";

const channel = (id: string, guildId: string, lastMessageId: string, extra: Record<string, unknown> = {}) =>
  ({ id, guild_id: guildId, type: CHANNEL_TYPE.GUILD_TEXT, name: `chan-${id.slice(-1)}`, last_message_id: lastMessageId, ...extra });

const LISTINGS: Record<string, unknown[]> = {
  [FREQUENT]: [
    { id: CATEGORY, guild_id: FREQUENT, type: CHANNEL_TYPE.GUILD_CATEGORY, name: "Chat" },
    channel(BUSY, FREQUENT, NEW, { parent_id: CATEGORY }),
    channel(QUIET, FREQUENT, OLD),
    channel(EXCLUDED, FREQUENT, NEW),
    channel(UNCOLLECTED, FREQUENT, NEW),
  ],
  [LISTED]: [channel(LISTED_BUSY, LISTED, NEWER), channel(UNLISTED, LISTED, NEWER)],
  [SPARSE]: [channel(SPARSE_CHANNEL, SPARSE, NEW)],
};
const lastMessageIds = new Map(Object.values(LISTINGS).flat().map((ch) => {
  const { id, last_message_id } = ch as { id: string; last_message_id?: string };
  return [id, last_message_id];
}));

const THREAD = "730000000000000001";
const recent = (minutes: number) => dateToSnowflake(new Date(Date.now() - minutes * 60_000));

function threadState(ids: string[]) {
  const state = discordState();
  state.threadsDiscoveredGuilds = [FREQUENT];
  state.knownGuildThreadIds = { [FREQUENT]: ids };
  state.threadParents = Object.fromEntries(ids.map(id => [id, BUSY]));
  const cursor = recent(5);
  for (const id of ids) state.channelCursors[id] = cursor;
  return state;
}

const message = (channelId: string, newest: string) => ({
  id: newest, type: 0, content: "hi", channel_id: channelId,
  author: { id: "u2", username: "bob", global_name: "Bob", discriminator: "0", avatar: null },
  timestamp: "2026-06-22T12:00:00.000Z", edited_timestamp: null, tts: false, mention_everyone: false,
  mentions: [], mention_roles: [], attachments: [], embeds: [], reactions: [], pinned: false,
});

function fakeDiscord(opts: { respond?: (url: URL) => Response | undefined; emptyHistory?: boolean; threads?: Record<string, string | number> } = {}) {
  const calls: string[] = [];
  const threads = opts.threads ?? {};
  const respond = opts.respond ?? (() => undefined);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    calls.push(url.pathname);
    const response = respond(url);
    if (response) return response;
    if (url.pathname.endsWith("/users/@me")) return Response.json({ id: "user-1", username: "alice" });
    const guildId = url.pathname.match(/\/guilds\/(\d+)\/channels$/)?.[1];
    if (guildId) return Response.json(LISTINGS[guildId] ?? []);
    const threadId = url.pathname.match(/\/channels\/(\d+)$/)?.[1];
    if (threadId) {
      const newest = threads[threadId];
      return typeof newest === "number" ? new Response(null, { status: newest }) :
        Response.json(channel(threadId, FREQUENT, newest, { type: CHANNEL_TYPE.PUBLIC_THREAD, parent_id: BUSY }));
    }
    if (url.pathname.endsWith("/threads/search")) return Response.json({ threads: [], has_more: false });
    const channelId = url.pathname.match(/\/channels\/(\d+)\/messages$/)?.[1];
    const newest = channelId && (threads[channelId] ?? lastMessageIds.get(channelId));
    if (channelId && newest && !opts.emptyHistory && BigInt(url.searchParams.get("after") ?? "0") < BigInt(newest)) {
      return Response.json([message(channelId, String(newest))]);
    }
    return Response.json([]);
  }) as unknown as typeof fetch;
  return calls;
}

function discordState(): DiscordApiSyncState {
  return {
    userId: "user-1", username: "alice", guildSparseCursors: {}, threadsDiscoveredGuilds: [], knownDMChannelIds: [],
    backfilledDMChannelIds: [], guildMetaAt: { [FREQUENT]: { name: "Trailhead Collective", at: "2026-06-22T00:00:00.000Z" } },
    channelCursors: Object.fromEntries([BUSY, QUIET, EXCLUDED, LISTED_BUSY, UNLISTED, SPARSE_CHANNEL].map((id) => [id, OLD])),
  };
}

function setGuilds(guilds: Record<string, unknown>) {
  upsertSyncSourcePatch("discord", { settings: { guilds } }, getAppStateDb());
}

const originalFetch = globalThis.fetch;
const originalToken = process.env.DISCORD_TOKEN;

beforeEach(() => {
  setSystemTime(new Date("2026-06-01T12:05:00Z"));
  process.env.DISCORD_TOKEN = `token-${randomUUID()}`;
  const appDb = getAppStateDb();
  deleteSyncState(appDb, "discord-api");
  deleteSyncState(appDb, "discord-servers");
  const db = getDb();
  initDb(db);
  db.prepare("DELETE FROM events WHERE source = 'discord'").run();
  db.close();
});

afterEach(() => {
  resetDiscordRequestHoldForTests();
  resetThreadSearchesForTests();
  setSystemTime();
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.DISCORD_TOKEN;
  else process.env.DISCORD_TOKEN = originalToken;
});

describe("Discord server pass", () => {
  test("lists each frequent server once and fetches only its moved, collected, included channels", async () => {
    setGuilds({
      [FREQUENT]: { name: "Configured name", mode: "full", sync: "frequent", timeline: "never", exclude_channels: [EXCLUDED] },
      [LISTED]: { name: "Board Games", mode: "full", sync: "frequent", timeline: "participating", channels: [LISTED_BUSY] },
      [NORMAL]: { name: "Climbing Club", mode: "full" },
      [SPARSE]: { name: "Open Source Commons", mode: "sparse", sync: "frequent" },
    });
    const calls = fakeDiscord();

    // An interrupted first full sync leaves an empty thread list, which must not start searches.
    const first = await runSourceOnce("discord-servers", { state: { "discord-api": { ...discordState(), knownGuildThreadIds: { [FREQUENT]: [] } } } });

    expect(first.result).toMatchObject({ success: true, eventsAdded: 2 });
    expect(calls.filter((path) => !path.endsWith("/users/@me"))).toEqual([
      `/api/v10/guilds/${FREQUENT}/channels`,
      `/api/v10/guilds/${LISTED}/channels`,
      `/api/v10/channels/${BUSY}/messages`,
      `/api/v10/channels/${LISTED_BUSY}/messages`,
    ]);
    const db = getDb();
    const stored = db.prepare(
      "SELECT json_extract(raw_data, '$._channel') AS channel FROM events WHERE source = 'discord' ORDER BY conversation_id",
    ).all() as { channel: string }[];
    db.close();
    // Stored as the full sync stores them: the cached server name, and no category for a channel list.
    expect(stored.map((row) => JSON.parse(row.channel))).toMatchObject([
      { guild_id: FREQUENT, guild_name: "Trailhead Collective", category: "Chat" },
      { guild_id: LISTED, guild_name: "Board Games" },
    ]);

    calls.length = 0;
    const idle = await runSourceOnce("discord-servers");
    expect(idle.result).toMatchObject({ skipped: true, metadata: { skipReason: "No new server messages", requests: 2 } });
  });

  test("stores a thread for chat delivery, then the full sync continues from its cursor", async () => {
    const config = { guilds: {
      [FREQUENT]: { mode: "full", sync: "frequent", exclude_channels: [EXCLUDED, UNCOLLECTED] },
    } };
    upsertSyncSourcePatch("discord", { enabled: true, settings: config }, getAppStateDb());
    const dormant = "730000000000000002";
    const state = threadState([THREAD, dormant]);
    state.channelCursors[dormant] = recent(31);
    const threads: Record<string, string> = { [THREAD]: recent(2), [dormant]: recent(3) };
    const calls = fakeDiscord({ threads });
    const pass = await runSourceOnce("discord-servers", { state: { "discord-api": state } });
    expect(pass.result).toMatchObject({ success: true, eventsAdded: 2 });
    const db = getDb();
    expect(await subscriptionSource(wrapDatabase(db), THREAD)).toMatchObject({
      thread: true, through: threads[THREAD], parent: BUSY,
    });
    const first = threads[THREAD];
    calls.length = 0;
    const quiet = await runSourceOnce("discord-servers");
    expect(quiet.result).toMatchObject({ skipped: true, metadata: { requests: 4, skipReason: "No new server messages" } });
    expect(calls.slice(0, 2)).toEqual([`/api/v10/guilds/${FREQUENT}/channels`, `/api/v10/channels/${THREAD}`]);
    threads[THREAD] = recent(1);
    const full = await discordSyncSource.sync({ verbose: false, intervalMs: 30 * 60_000, config: { sources: { discord: config } } });
    expect(full).toMatchObject({ success: true });
    expect(db.query("SELECT source_id FROM events WHERE conversation_id = ? ORDER BY source_id").values(THREAD))
      .toEqual([[first], [threads[THREAD]]]);
    expect(db.query("SELECT source_id FROM events WHERE conversation_id = ?").values(dormant))
      .toEqual([[threads[dormant]]]);
    db.close();
  });

  test("finds new and revived threads, including the opening forum post, and skips exclusions", async () => {
    setGuilds({ [FREQUENT]: { sync: "frequent", exclude_channels: [EXCLUDED, "103"] } });
    const state = threadState([THREAD]);
    state.channelCursors[THREAD] = recent(5 * 1440);
    state.forbiddenChannelIds = { "104": new Date().toISOString(), [QUIET]: new Date().toISOString() };
    const forum = recent(10);
    const threads = { [THREAD]: recent(1), [forum]: forum, "102": recent(2), "103": recent(3), "104": recent(4) };
    const calls = fakeDiscord({ threads, respond(url) {
      if (url.pathname.endsWith("/channels")) return Response.json([
        ...LISTINGS[FREQUENT], channel("105", FREQUENT, forum, { type: CHANNEL_TYPE.GUILD_FORUM }),
      ]);
      const parent = url.pathname.match(/channels\/(\d+)\/threads\/search/)?.[1];
      if (!parent) return;
      expect(url.searchParams.get("archived")).toBe("false");
      expect(url.searchParams.get("offset")).toBe("0");
      expect(url.searchParams.get("sort_by")).toBe("last_message_time");
      expect(url.searchParams.get("sort_order")).toBe("desc");
      const ids = parent === BUSY ? [THREAD, "102", "103", "104"] : parent === "105" ? [forum] : [];
      return Response.json({ threads: ids.map(id => channel(id, FREQUENT, threads[id], {
        parent_id: parent, type: CHANNEL_TYPE.PUBLIC_THREAD,
      })), has_more: true });
    } });
    const run = await runSourceOnce("discord-servers", { state: { "discord-api": state } });
    expect(run.result).toMatchObject({ success: true, eventsAdded: 4 });
    expect(calls.filter(c => c.endsWith("/threads/search"))).toHaveLength(3);
    expect(calls.some(c => [EXCLUDED, QUIET, "103", "104"].includes(c.split("/")[4]))).toBe(false);
    const saved = getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")!;
    expect(saved.threadParents).toMatchObject({ [forum]: "105", "102": BUSY });
    expect(saved.knownGuildThreadIds?.[FREQUENT]?.sort()).toEqual([THREAD, forum, "102"].sort());
    using db = getDb();
    expect(db.query("SELECT source_id FROM events WHERE conversation_id = ?").values(forum)).toEqual([[forum]]);
    expect(db.query("SELECT raw_data ->> '$._channel.category' FROM events WHERE conversation_id = '102'").values()).toEqual([["Chat"]]);
  });

  test("does not collect a discovered thread whose history is refused", async () => {
    setGuilds({ [FREQUENT]: { sync: "frequent", exclude_channels: [EXCLUDED, QUIET, UNCOLLECTED] } });
    const calls = fakeDiscord({ respond(url) {
      if (url.pathname.endsWith("/threads/search")) return Response.json({ threads: [
        channel(THREAD, FREQUENT, recent(1), { type: CHANNEL_TYPE.PUBLIC_THREAD, parent_id: BUSY }),
      ] });
      if (url.pathname.endsWith(`/${THREAD}/messages`)) return new Response(null, { status: 403 });
    } });
    await runSourceOnce("discord-servers", { state: { "discord-api": threadState([]) } });
    const saved = getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")!;
    expect(saved.channelCursors[THREAD]).toBeUndefined();
    expect(saved.threadParents?.[THREAD]).toBeUndefined();
    expect(saved.knownGuildThreadIds?.[FREQUENT] ?? []).not.toContain(THREAD);
    await runSourceOnce("discord-servers");
    expect(calls.filter(c => c.endsWith(`/${THREAD}/messages`))).toHaveLength(1);
  });

  const searches = (calls: string[]) => calls.filter(c => c.endsWith("/threads/search")).length;

  // The pass backs off once, then checks channels again without searching for half an hour.
  async function expectSearchPause(calls: string[]) {
    expect(searches(calls)).toBe(1);
    expect(getSyncState(getAppStateDb(), "discord-servers")).toBeTruthy();
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    expect((await runSourceOnce("discord-servers")).result).toMatchObject({ success: true });
    expect(getSyncState(getAppStateDb(), "discord-servers")).toBeNull();
    expect(searches(calls)).toBe(1);
    setSystemTime(new Date(Date.now() + 25 * 60_000));
    await runSourceOnce("discord-servers");
    expect(searches(calls)).toBe(2);
  }

  test("a found thread that can't be fetched pauses searches, not channels", async () => {
    setGuilds({ [FREQUENT]: { sync: "frequent", exclude_channels: [EXCLUDED, QUIET, UNCOLLECTED] } });
    const calls = fakeDiscord({ respond(url) {
      if (url.pathname.endsWith("/threads/search")) return Response.json({ threads: [
        channel(THREAD, FREQUENT, recent(1), { type: CHANNEL_TYPE.PUBLIC_THREAD, parent_id: BUSY }),
      ] });
      if (url.pathname.endsWith(`/${THREAD}/messages`)) return new Response(null, { status: 400 });
    } });
    const run = await runSourceOnce("discord-servers", { state: { "discord-api": threadState([]) } });
    expect(run.result).toMatchObject({ success: false, eventsAdded: 1 });
    expect(getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")?.knownGuildThreadIds?.[FREQUENT]).toEqual([]);
    await expectSearchPause(calls);
  });

  for (const status of [403, 429, 500]) {
    test(`search HTTP ${status} leaves channel and busy thread progress intact`, async () => {
      setGuilds({ [FREQUENT]: { sync: "frequent", exclude_channels: [EXCLUDED, QUIET, UNCOLLECTED] } });
      const newest = recent(1);
      const calls = fakeDiscord({ threads: { [THREAD]: newest }, respond: url => url.pathname.endsWith("/threads/search")
        ? Response.json({ retry_after: 30 }, { status }) : undefined });
      const run = await runSourceOnce("discord-servers", { state: { "discord-api": threadState([THREAD]) } });
      expect(run.result).toMatchObject({ success: status === 403, eventsAdded: 2 });
      const saved = getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")!;
      expect(saved.channelCursors).toMatchObject({ [BUSY]: NEW, [THREAD]: newest });
      expect(searches(calls)).toBe(1);
      if (status === 403) {
        expect(saved.forbiddenThreadSearchParentIds?.[BUSY]).toBeDefined();
        expect(saved.forbiddenChannelIds?.[BUSY]).toBeUndefined();
        expect((await runSourceOnce("discord-servers")).result?.metadata?.requests).toBe(2);
        return;
      }
      await expectSearchPause(calls);
    });
  }

  test("fetches a found thread whose newest message was deleted once, until someone posts", async () => {
    setGuilds({ [FREQUENT]: { sync: "frequent", exclude_channels: [EXCLUDED, QUIET, UNCOLLECTED] } });
    const [deleted, next] = [recent(50), recent(1)];
    let newest = deleted;
    const state = threadState([THREAD]);
    state.channelCursors[THREAD] = recent(60);
    const calls = fakeDiscord({ respond(url) {
      if (url.pathname.endsWith("/threads/search")) return Response.json({ threads: [
        channel(THREAD, FREQUENT, newest, { type: CHANNEL_TYPE.PUBLIC_THREAD, parent_id: BUSY }),
      ] });
      if (url.pathname.endsWith(`/${THREAD}/messages`)) return Response.json(newest === next ? [message(THREAD, next)] : []);
    } });
    const fetches = () => calls.filter(c => c.endsWith(`/${THREAD}/messages`)).length;
    await runSourceOnce("discord-servers", { state: { "discord-api": state } });
    await runSourceOnce("discord-servers");
    expect([searches(calls), fetches()]).toEqual([2, 1]);
    newest = next;
    expect((await runSourceOnce("discord-servers")).result).toMatchObject({ eventsAdded: 1 });
    expect(fetches()).toBe(2);
  });

  test("rotates three recent parents and one quiet parent without writing on quiet passes", async () => {
    setGuilds({ [FREQUENT]: { sync: "frequent" } });
    const ids = ["201", "202", "203", "204", "205", "206"];
    const state = threadState(ids);
    for (const id of ids) {
      state.channelCursors[id] = recent(10 * 1440);
      state.threadParents![id] = id + "0";
    }
    const parents = [...ids, "207", "208"].map(id => channel(id + "0", FREQUENT, OLD));
    // A found thread whose newest message was deleted has nothing to store either.
    const empty = channel(THREAD, FREQUENT, recent(1), { type: CHANNEL_TYPE.PUBLIC_THREAD, parent_id: "2070" });
    const calls = fakeDiscord({ respond: url => url.pathname.endsWith("/channels") ? Response.json(parents)
      : url.pathname.endsWith("/2070/threads/search") ? Response.json({ threads: [empty] }) : undefined });
    using db = getDb();
    const version = db.query("PRAGMA data_version");
    const before = version.get();
    for (let i = 0; i < 2; i++) {
      const run = await runSourceOnce("discord-servers", i ? {} : { state: { "discord-api": state } });
      expect(run.result).toMatchObject({ skipped: true, metadata: { requests: i ? 5 : 7 } });
      const searched = calls.splice(0).filter(c => c.endsWith("/threads/search")).map(c => c.split("/")[4]);
      expect(searched.sort()).toEqual([...parents.slice(i * 3, i * 3 + 3), parents[6 + i]].map(p => p.id).sort());
    }
    expect(version.get()).toEqual(before);
  });

  test("finishes a thread longer than the page cap on a later search", async () => {
    setGuilds({ [FREQUENT]: { sync: "frequent", exclude_channels: [EXCLUDED, QUIET, UNCOLLECTED] } });
    // Avoid an fsync per message in the isolated test database.
    const open = schema.getDb;
    using fastWrites = spyOn(schema, "getDb").mockImplementation(() => {
      const db = open();
      db.exec("PRAGMA synchronous = OFF");
      return db;
    });
    const ids = Array.from({ length: 1001 }, (_, i) => String(BigInt(OLD) + BigInt(i + 10)));
    const thread = channel(THREAD, FREQUENT, ids[1000], { type: CHANNEL_TYPE.PUBLIC_THREAD, parent_id: BUSY });
    fakeDiscord({ threads: { [THREAD]: ids[1000] }, respond(url) {
      if (url.pathname.endsWith("/threads/search")) return Response.json({ threads: [thread] });
      if (!url.pathname.endsWith(`/${THREAD}/messages`)) return;
      const before = url.searchParams.get("before");
      const after = url.searchParams.get("after") ?? "0";
      const page = before ? ids.filter(id => id < before).slice(-1) : ids.filter(id => id > after).slice(0, 100);
      return Response.json(page.reverse().map(id => message(THREAD, id)));
    } });
    const first = await runSourceOnce("discord-servers", { state: { "discord-api": threadState([]) } });
    expect(first.result).toMatchObject({ success: true, eventsAdded: 1001 });
    expect(getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")?.channelCursors[THREAD]).toBe(ids[999]);
    expect((await runSourceOnce("discord-servers")).result).toMatchObject({ eventsAdded: 1 });
    using db = getDb();
    expect(db.query("SELECT source_id FROM events WHERE conversation_id = ? ORDER BY source_id").values(THREAD).flat()).toEqual(ids);
  });

  test("skips excluded, forbidden and old threads and isolates unavailable ones", async () => {
    setGuilds({ [FREQUENT]: { mode: "full", sync: "frequent", exclude_channels: [EXCLUDED] } });
    const ids = ["101", "102", "103", "104", "105", THREAD];
    const state = threadState(ids);
    state.threadParents!["101"] = EXCLUDED;
    state.forbiddenChannelIds = { "102": new Date().toISOString() };
    state.channelCursors["103"] = recent(31);
    const calls = fakeDiscord({ threads: { "104": 403, "105": 404, [THREAD]: recent(1) } });
    const pass = await runSourceOnce("discord-servers", { state: { "discord-api": state } });
    expect(pass.result).toMatchObject({ success: true, eventsAdded: 2 });
    expect(calls.filter(path => /\/channels\/\d+$/.test(path))).toEqual(
      ["104", "105", THREAD].map(id => `/api/v10/channels/${id}`));
    expect(getSyncState(getAppStateDb(), "discord-servers")).toBeNull();
    expect(getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")?.forbiddenChannelIds?.["104"]).toBeDefined();
  });

  test("checks only the six most recently active threads and respects skip_discovery", async () => {
    const ids = ["101", "102", "103", "104", "105", "106", "107"];
    const state = threadState(ids);
    ids.forEach((id, index) => { state.channelCursors[id] = recent(10 - index); });
    state.channelCursors[BUSY] = NEW;
    state.channelCursors[EXCLUDED] = NEW;
    const calls = fakeDiscord({ threads: Object.fromEntries(ids.map(id => [id, state.channelCursors[id]])) });
    setGuilds({ [FREQUENT]: { mode: "full", sync: "frequent" } });
    await runSourceOnce("discord-servers", { state: { "discord-api": state } });
    expect(calls.slice(2, 8)).toEqual(ids.slice(1).reverse().map(id => `/api/v10/channels/${id}`));
    setGuilds({ [FREQUENT]: { mode: "full", sync: "frequent", skip_discovery: true } });
    expect((await runSourceOnce("discord-servers")).result).toMatchObject({ skipped: true, metadata: { requests: 1 } });
  });

  test("keeps a server channel's cursor when Discord answers its messages with an empty page", async () => {
    // What Discord does when read history is denied: the listing moves, the messages come back [].
    setGuilds({ [FREQUENT]: { name: "Trailhead Collective", mode: "full", sync: "frequent" } });
    fakeDiscord({ emptyHistory: true });

    await runSourceOnce("discord-servers", { state: { "discord-api": discordState() } });

    const state = getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api");
    expect(state?.channelCursors[BUSY]).toBe(OLD);
  });

  test("makes no requests while no server is set to frequent", async () => {
    setGuilds({ [NORMAL]: { name: "Climbing Club", mode: "full" } });
    const calls = fakeDiscord();

    const run = await runSourceOnce("discord-servers", { state: { "discord-api": discordState() } });

    expect(run.cannotSync).toBe("No Discord servers are set to Frequent");
    expect(calls).toEqual([]);
  });
});
