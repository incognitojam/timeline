import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { upsertSyncSourcePatch } from "../../sync/config";
import { recordSkippedSync } from "../../sync/log";
import { runSourceOnce } from "../../sync/once";
import { discordApp } from "./app-listing";
import { CHANNEL_TYPE, dateToSnowflake, setDiscordClientSleepForTests } from "./client";
import { discordServersSyncSource } from "./server-pass";
import type { DiscordApiSyncState } from "./sync";

const account = "100";
const guild = "200";
const parent = "300";
const dm = "400";
const thread = "500";
const key = (a: string, b: string) => a.padStart(20, "0") + ":" + b.padStart(20, "0");
const ago = (minutes: number) => dateToSnowflake(new Date(Date.now() - minutes * 60000));
const originalToken = process.env.DISCORD_TOKEN;
const originalFetch = globalThis.fetch;
let root: string;
let cache: Database;
let state: DiscordApiSyncState;
let calls: string[];
let messages: Record<string, string>;
let content: string;
let failure: string | undefined;
const servers = "discord-servers";
const dms = "discord-dms";
const run = (source = servers) => runSourceOnce(source, { state: { "discord-api": state } });

function channel(id: string, type: number, fields: Record<string, unknown> = {}) {
  const guild_id = type === 1 || type === 3 ? undefined : guild;
  cache.run("INSERT OR REPLACE INTO channels VALUES (?, ?)", [key(guild_id ?? "0", id),
    Buffer.from(JSON.stringify({ id, type, guild_id, name: "Topic", ...fields }))]);
}

function signal(id: string, newest: string) {
  cache.run("INSERT INTO messages VALUES (?, ?)", [key(id, newest), Buffer.from(JSON.stringify({ id: newest, channel_id: id }))]);
}

function settings(extra = {}) {
  upsertSyncSourcePatch("discord", { settings: { guilds: { [guild]: { mode: "full", sync: "frequent", ...extra } } } }, getAppStateDb());
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "discord-app-"));
  spyOn(discordApp, "storeRoot").mockImplementation(() => root);
  mkdirSync(join(root, account));
  cache = new Database(join(root, account, "cache.sqlite"));
  cache.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=10;
    CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID;
    CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID;
    CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID;
    INSERT INTO meta VALUES ('cache_version', x'35');`);
  channel("201", 4, { name: "Category" });
  const collected = ago(60);
  channel(parent, 0, { parent_id: "201", last_message_id: collected });
  channel("301", 15);
  channel("302", 0);
  const live = ago(1);
  signal("302", live);
  state = { userId: account, username: "alice", channelCursors: { [parent]: collected, "302": live },
    threadsDiscoveredGuilds: [guild], knownGuildThreadIds: { [guild]: [] }, knownDMChannelIds: [], backfilledDMChannelIds: [], guildSparseCursors: {} };
  settings();
  using db = getDb();
  initDb(db);
  db.run("DELETE FROM events WHERE source='discord'");
  for (const source of [servers, dms]) deleteSyncState(getAppStateDb(), source);
  setDiscordClientSleepForTests(async () => {});
  process.env.DISCORD_TOKEN = crypto.randomUUID();
  calls = [];
  messages = {};
  content = "new";
  failure = undefined;
  globalThis.fetch = (async input => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    if (path === "/users/@me") return Response.json({ id: account, username: "alice" });
    calls.push(path);
    if (path.endsWith("/channels")) return Response.json([]);
    const id = path.split("/")[2];
    if (id === failure) return new Response(null, { status: 400 });
    const newest = messages[id];
    if (!newest || BigInt(newest) <= BigInt(url.searchParams.get("after") ?? "0")) return Response.json([]);
    return Response.json([{ id: newest, channel_id: id, type: 0, flags: 0, content, timestamp: new Date().toISOString(),
      author: { id: "900", username: "bob" }, mentions: [], mention_roles: [], attachments: [], embeds: [], reactions: [] }]);
  }) as typeof fetch;
});

afterEach(() => {
  cache.close();
  setSystemTime();
  spyOn(discordApp, "storeRoot").mockRestore();
  setDiscordClientSleepForTests(null);
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.DISCORD_TOKEN;
  else process.env.DISCORD_TOKEN = originalToken;
});

test("quiet app checks make no requests or Timeline writes after account verification", async () => {
  await run();
  calls.length = 0;
  using db = getDb();
  const version = db.query("PRAGMA data_version");
  const before = version.get();
  for (const source of [servers, dms]) {
    const pass = await runSourceOnce(source);
    expect(pass.result).toMatchObject({ skipped: true, metadata: { listing: "app", requests: 0 } });
    const db = getAppStateDb();
    recordSkippedSync(db, null, pass.result!, true);
    recordSkippedSync(db, null, pass.result!, true);
    expect(db.query("SELECT repeat_count FROM sync_log WHERE source=? ORDER BY id DESC LIMIT 1").values(source)).toEqual([[2]]);
  }
  expect(calls).toEqual([]);
  expect(version.get()).toEqual(before);
});

for (const kind of ["channel", "known", "revived", "new", "forum"]) {
  test(`fetches only the changed ${kind} conversation`, async () => {
    const newest = ago(1);
    const id = kind === "forum" ? newest : kind === "channel" ? parent : thread;
    if (id !== parent) channel(id, 11, { parent_id: kind === "forum" ? "301" : parent, last_message_id: newest });
    if (kind === "revived") signal(id, ago(6000));
    if (kind === "known" || kind === "revived") {
      state.channelCursors[id] = ago(kind === "known" ? 5 : 5000);
      state.knownGuildThreadIds = { [guild]: [id] };
      state.threadParents = { [id]: parent };
    }
    if (kind === "channel") signal(id, newest);
    messages[id] = newest;
    expect((await run()).result).toMatchObject({ success: true, eventsAdded: 1 });
    expect(calls).toEqual([`/channels/${id}/messages`]);
    const saved = getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")!;
    expect(saved.channelCursors[id]).toBe(newest);
    if (id !== parent) {
      expect(saved.threadParents?.[id]).toBe(kind === "forum" ? "301" : parent);
      expect(saved.knownGuildThreadIds?.[guild]).toContain(id);
    }
    using db = getDb();
    if (kind !== "forum") expect(db.query("SELECT raw_data ->> '$._channel.category' FROM events WHERE source='discord'").values()).toEqual([["Category"]]);
  });
}

test("a new DM keeps recipient names and is rechecked for edits", async () => {
  channel(dm, CHANNEL_TYPE.DM, { name: undefined, recipients: [{ id: "900", username: "bob", global_name: "Bob" }] });
  signal(dm, messages[dm] = ago(1));
  expect((await run(dms)).result).toMatchObject({ eventsAdded: 1 });
  using db = getDb();
  expect(db.query("SELECT raw_data ->> '$._channel.name' FROM events WHERE source='discord'").values()).toEqual([["Bob"]]);
  content = "edited";
  expect((await runSourceOnce(dms)).result).toMatchObject({ eventsUpdated: 1 });
  expect(calls).toEqual(Array(3).fill(`/channels/${dm}/messages`));
});

test("a group DM keeps its name and people, without probing hidden DMs", async () => {
  state.knownDMChannelIds = ["401"];
  state.backfilledDMChannelIds = ["401"];
  channel(dm, 3, { name: "Study", last_message_id: ago(60), recipients: [
    { id: "900", username: "bob" }, { id: "901", username: "carol" },
  ] });
  signal(dm, messages[dm] = ago(25));
  expect((await run(dms)).result).toMatchObject({ eventsAdded: 1 });
  expect(calls).toEqual([`/channels/${dm}/messages`]);
  using db = getDb();
  expect(db.query("SELECT raw_data ->> '$._channel.name', json_array_length(raw_data, '$._channel.recipients') FROM events WHERE source='discord'").values()).toEqual([["Study", 2]]);
});

test("after backoff, other conversations go before a persistently failing channel", async () => {
  signal(parent, ago(3));
  channel(thread, 11, { parent_id: parent, last_message_id: messages[thread] = ago(2) });
  failure = parent;
  expect((await run()).result).toMatchObject({ success: false });
  expect((await runSourceOnce(servers)).result?.metadata?.skipReason).toContain("Backing off");
  deleteSyncState(getAppStateDb(), servers);
  expect((await runSourceOnce(servers)).result).toMatchObject({ success: false, eventsAdded: 1 });
  expect(calls).toEqual([parent, thread, parent].map(id => `/channels/${id}/messages`));
});

test("an incomplete new DM uses Discord's listing", async () => {
  channel(dm, 1, { name: undefined, recipients: ["900"], last_message_id: ago(1) });
  await run(dms);
  expect(calls).toEqual(["/users/@me/channels"]);
});

test("quiet checks through the app and through Discord share one history row", async () => {
  const appDb = getAppStateDb();
  const results = [(await run()).result!];
  cache.exec("DELETE FROM messages");
  results.push((await run()).result!);
  signal("302", state.channelCursors["302"]);
  results.push((await run()).result!);
  expect(results.map(result => result.metadata?.listing)).toEqual(["app", "api", "app"]);
  for (const result of results) recordSkippedSync(appDb, null, result, true);
  expect(appDb.query("SELECT repeat_count FROM sync_log WHERE source=? ORDER BY id DESC LIMIT 1").values(servers)).toEqual([[3]]);
});

test("asks Discord when the app's cache is incomplete", async () => {
  channel(parent, 0, { parent_id: "201", last_message_id: null });
  await run();
  expect(calls.splice(0)).toEqual([`/guilds/${guild}/channels`]);

  signal(parent, ago(50));
  signal(dm, ago(20));
  await run(dms);
  expect(calls.splice(0)).toEqual(["/users/@me/channels"]);

  cache.run("DELETE FROM messages WHERE k LIKE ?", [`%${dm}:%`]);
  settings({ sync: "normal" });
  upsertSyncSourcePatch("discord", { settings: { guilds: { "299": { mode: "full", sync: "frequent" } } } }, getAppStateDb());
  await run();
  expect(calls).toEqual(["/guilds/299/channels"]);
});

for (const app of ["shows as quiet", "doesn't list", "lists before the first full sync finished"]) {
  test(`asks Discord about a recent thread the app ${app}`, async () => {
    state.channelCursors[thread] = ago(5);
    state.knownGuildThreadIds = { [guild]: [thread] };
    state.threadParents = { [thread]: parent };
    messages[thread] = ago(1);
    if (app === "shows as quiet") channel(thread, 11, { parent_id: parent, last_message_id: state.channelCursors[thread] });
    if (app.startsWith("lists")) {
      state.threadsDiscoveredGuilds = [];
      channel(thread, 11, { parent_id: parent, last_message_id: messages[thread] });
    }
    const api = globalThis.fetch;
    globalThis.fetch = (async input => {
      if (!String(input).endsWith(`/channels/${thread}`)) return api(input);
      calls.push(`/channels/${thread}`);
      return Response.json({ id: thread, type: 11, guild_id: guild, parent_id: parent, name: "Thread", last_message_id: messages[thread] });
    }) as typeof fetch;
    expect((await run()).result).toMatchObject({ eventsAdded: 1, metadata: { listing: "app" } });
    expect(calls).toEqual([`/channels/${thread}`, `/channels/${thread}/messages`]);
  });
}

test("a server the app lists in part is listed by Discord, and only it retries every pass", async () => {
  // A second Frequent server comes from the app. This one has a thread without its parent.
  const other = "290";
  const quiet = ago(40);
  cache.run("INSERT INTO channels VALUES (?, ?)", [key(other, "291"),
    Buffer.from(JSON.stringify({ id: "291", type: 0, guild_id: other, name: "Other", last_message_id: ago(3) }))]);
  state.channelCursors["291"] = quiet;
  state.channelCursors[thread] = ago(5);
  state.knownGuildThreadIds = { [guild]: [thread] };
  state.threadParents = { [thread]: parent };
  channel(thread, 11, { parent_id: "399", last_message_id: ago(1) });
  settings();
  upsertSyncSourcePatch("discord", { settings: { guilds: { [guild]: { mode: "full", sync: "frequent" }, [other]: { mode: "full", sync: "frequent" } } } }, getAppStateDb());
  const api = globalThis.fetch;
  const newest = ago(1);
  globalThis.fetch = (async input => {
    const path = new URL(String(input)).pathname.replace("/api/v10", "");
    if (path === `/guilds/${guild}/channels`) calls.push(path);
    if (path === `/guilds/${guild}/channels`) return Response.json([{ id: parent, type: 0, guild_id: guild, name: "Topic", last_message_id: newest }]);
    if (path === `/channels/${thread}`) return Response.json({ id: thread, type: 11, guild_id: guild, parent_id: parent, name: "Thread", last_message_id: newest });
    return api(input);
  }) as typeof fetch;
  // Every history answers empty, as when Discord briefly refuses access.
  const first = await run();
  expect(first.result?.metadata).toMatchObject({ listing: "app" });
  const expected = [`/guilds/${guild}/channels`, ...[parent, "291", thread].map(id => `/channels/${id}/messages`)];
  expect(calls.splice(0).sort()).toEqual(expected.sort());
  await runSourceOnce(servers);
  expect(calls.sort()).toEqual(expected.filter(path => !path.includes("291")));
});

test("a closed app's store is left untouched", async () => {
  cache.close();
  expect(readdirSync(join(root, account))).toEqual(["cache.sqlite"]);
  await run();
  expect(calls).toEqual([`/guilds/${guild}/channels`]);
  expect(readdirSync(join(root, account))).toEqual(["cache.sqlite"]);
});

test("tries an unavailable conversation again an hour later", async () => {
  channel(thread, 11, { parent_id: parent, last_message_id: ago(3) });
  await run();
  await runSourceOnce(servers);
  expect(calls).toHaveLength(1);
  const live = ago(-60);
  cache.run("DELETE FROM messages");
  setSystemTime(new Date(Date.now() + 61 * 60_000));
  signal("302", live);
  await runSourceOnce(servers);
  expect(calls.filter(path => path === `/channels/${thread}/messages`)).toHaveLength(2);
});

test("a cancelled quiet check keeps the back-off count", async () => {
  const controller = new AbortController();
  await run();
  const backoff = { failures: 2, retryAt: new Date(0).toISOString() };
  setSyncState(getAppStateDb(), servers, backoff);
  controller.abort();
  const result = await discordServersSyncSource.sync({ verbose: false, intervalMs: 120_000, signal: controller.signal, config: { sources: {} } });
  expect(result.metadata).toMatchObject({ cancelled: true });
  expect(getSyncState<typeof backoff>(getAppStateDb(), servers)).toEqual(backoff);
});

test("respects first discovery, exclusions, manual lists, forbidden parents and skip_discovery", async () => {
  channel(thread, 11, { parent_id: parent, last_message_id: ago(1) });
  state.threadsDiscoveredGuilds = [];
  await run();
  state.threadsDiscoveredGuilds = [guild];
  for (const extra of [{ exclude_channels: [parent] }, { exclude_channels: [thread] }, { channels: [parent] }, { skip_discovery: true }]) {
    settings(extra);
    await run();
  }
  settings();
  state.forbiddenChannelIds = { [parent]: new Date().toISOString() };
  await run();
  expect(calls).toEqual([]);
});

test("does not refetch deleted newest messages until the signal changes", async () => {
  channel(thread, 11, { parent_id: parent, last_message_id: ago(3) });
  signal(parent, ago(2));
  await run();
  await runSourceOnce(servers);
  expect(calls).toHaveLength(2);
  expect(getSyncState<DiscordApiSyncState>(getAppStateDb(), "discord-api")?.knownGuildThreadIds?.[guild]).toEqual([]);
  signal(parent, messages[parent] = ago(1));
  expect((await runSourceOnce(servers)).result).toMatchObject({ eventsAdded: 1 });
  expect(calls).toHaveLength(3);
});

for (const [reason, sql] of Object.entries({
  stale: "DELETE FROM messages", schema: "PRAGMA user_version=11", version: "UPDATE meta SET v=x'36'",
  missing: "DROP TABLE messages", malformed: "UPDATE channels SET v=x'7b'",
  locked: "PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE", account: "",
})) {
  test(`falls back to the API for ${reason}`, async () => {
    if (sql) cache.exec(sql);
    else root = join(root, "other");
    if (reason === "stale") signal("302", ago(16));
    const pass = await run();
    expect(pass.result).toMatchObject({ success: true, skipped: true });
    if (["schema", "version", "missing", "malformed"].includes(reason)) {
      expect(pass.result?.metadata?.skipReason).toContain("Discord app changed");
    }
    if (["account", "locked", "stale"].includes(reason)) expect(pass.result?.metadata?.skipReason).toBe("No new server messages");
    await runSourceOnce(dms);
    expect(calls).toEqual([`/guilds/${guild}/channels`, "/users/@me/channels"]);
  });
}
