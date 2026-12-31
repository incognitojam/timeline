// The fast-pass core (back-off, paging checks, cursors, local work) is tested
// through the DM pass in dm-pass.test.ts; these tests cover what the server pass lists.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "crypto";
import { deleteSyncState, getAppStateDb, getSyncState } from "../../db/app-state";
import { wrapDatabase } from "../../db/pool";
import { getDb, initDb } from "../../db/schema";
import { upsertSyncSourcePatch } from "../../sync/config";
import { runSourceOnce } from "../../sync/once";
import { CHANNEL_TYPE, dateToSnowflake, setDiscordClientSleepForTests } from "./client";
import { subscriptionSource } from "./refresh";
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

function fakeDiscord(opts: { emptyHistory?: boolean; threads?: Record<string, string | number> } = {}) {
  const calls: string[] = [];
  const threads = opts.threads ?? {};
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    calls.push(url.pathname);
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
      return Response.json([{
        id: newest, type: 0, content: "hi", channel_id: channelId,
        author: { id: "u2", username: "bob", global_name: "Bob", discriminator: "0", avatar: null },
        timestamp: "2026-06-22T12:00:00.000Z", edited_timestamp: null, tts: false, mention_everyone: false,
        mentions: [], mention_roles: [], attachments: [], embeds: [], reactions: [], pinned: false,
      }]);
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
  setSystemTime(new Date("2026-06-01T12:05:00Z")); // between two checks of quiet threads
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

    const first = await runSourceOnce("discord-servers", { state: { "discord-api": discordState() } });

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
    expect(quiet.result).toMatchObject({ skipped: true, metadata: { requests: 2, skipReason: "No new server messages" } });
    expect(calls).toEqual([`/api/v10/guilds/${FREQUENT}/channels`, `/api/v10/channels/${THREAD}`]);
    threads[THREAD] = recent(1);
    const full = await discordSyncSource.sync({ verbose: false, intervalMs: 30 * 60_000, config: { sources: { discord: config } } });
    expect(full).toMatchObject({ success: true });
    expect(db.query("SELECT source_id FROM events WHERE conversation_id = ? ORDER BY source_id").values(THREAD))
      .toEqual([[first], [threads[THREAD]]]);
    expect(db.query("SELECT source_id FROM events WHERE conversation_id = ?").values(dormant))
      .toEqual([[threads[dormant]]]);
    db.close();
  });

  test("checks threads from the last day every ten minutes", async () => {
    setGuilds({ [FREQUENT]: { mode: "full", sync: "frequent", exclude_channels: [EXCLUDED, UNCOLLECTED] } });
    const [quiet, old] = ["101", "102"];
    const state = threadState([THREAD, quiet, old]);
    state.channelCursors[quiet] = recent(23 * 60);
    state.channelCursors[old] = recent(25 * 60);
    const threads: Record<string, string> = { [THREAD]: state.channelCursors[THREAD], [quiet]: recent(1), [old]: recent(1) };
    const calls = fakeDiscord({ threads });
    const checked = () => calls.splice(0).filter(path => /\/channels\/\d+$/.test(path)).map(path => path.split("/").at(-1));
    await runSourceOnce("discord-servers", { state: { "discord-api": state } });
    expect(checked()).toEqual([THREAD]);
    setSystemTime(new Date(Date.now() + 6 * 60_000));
    expect((await runSourceOnce("discord-servers")).result).toMatchObject({ eventsAdded: 1 });
    expect(checked()).toEqual([THREAD, quiet]);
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
    expect(calls.slice(2)).toEqual(ids.slice(1).reverse().map(id => `/api/v10/channels/${id}`));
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
