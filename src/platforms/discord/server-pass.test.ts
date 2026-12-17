// The fast-pass core (back-off, paging checks, cursors, local work) is tested
// through the DM pass in dm-pass.test.ts; these tests cover what the server pass lists.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { deleteSyncState, getAppStateDb, getSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { upsertSyncSourcePatch } from "../../sync/config";
import { runSourceOnce } from "../../sync/once";
import { CHANNEL_TYPE, setDiscordClientSleepForTests } from "./client";
import type { DiscordApiSyncState } from "./sync";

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

function fakeDiscord(opts: { emptyHistory?: boolean } = {}) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    calls.push(url.pathname);
    if (url.pathname.endsWith("/users/@me")) return Response.json({ id: "user-1", username: "alice" });
    const guildId = url.pathname.match(/\/guilds\/(\d+)\/channels$/)?.[1];
    if (guildId) return Response.json(LISTINGS[guildId] ?? []);
    const channelId = url.pathname.match(/\/channels\/(\d+)\/messages$/)?.[1];
    const newest = channelId && lastMessageIds.get(channelId);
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
