import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { deleteSecret, getSecretStatus, setSecret } from "../../config/secrets";
import { initAppStateDb, setSyncState } from "../../db/app-state";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { LocalWorkGate } from "../../jobs/local-work";
import { createReactionBackfill } from "./backfill-worker";
import { BOT_SECRET } from "./shared/backfill";

let state: Database;
let db: Database;
const preview = { action: "preview", guild: "22", channel: "33" } as const;
const previous = process.env[BOT_SECRET.name];

beforeEach(() => {
  delete process.env[BOT_SECRET.name];
  deleteSecret(BOT_SECRET.name);
  state = new Database(":memory:");
  initAppStateDb(state);
  setSyncState(state, "discord-api", { userId: "11" });
  state.run("INSERT INTO sync_sources (source,settings) VALUES ('discord',?)", [
    JSON.stringify({ guilds: { "22": { exclude_channels: ["35"] }, "23": { sync: "off" } } }),
  ]);
  db = new Database(":memory:");
  initDb(db);
  for (const channel of ["33", "34", "35"]) {
    const raw = { id: channel, _channel: {
      id: channel, guild_id: "22", name: channel === "34" ? "Game night" : "general",
      type: channel === "34" ? "GuildPublicThread" : "GuildTextChat",
    }, reactions: [{ count: 1, emoji: { name: "⚡" } }] };
    db.run(`INSERT INTO events(source, source_id, source_account, conversation_id, timestamp, title, type, raw_data)
      VALUES('discord', ?, '11', ?, '2024-03-01T00:00:00Z', 'Synthetic channel', 'message:guild', ?)`, [channel, channel, JSON.stringify(raw)]);
  }
});

afterEach(() => {
  setSystemTime();
  deleteSecret(BOT_SECRET.name);
  if (previous !== undefined) process.env[BOT_SECRET.name] = previous;
  state.close();
  db.close();
});

const read = () => Database.deserialize(db.serialize());

test("preview is local, enforces channel exclusions and binds approval to account and preview", () => {
  const { command } = createReactionBackfill(new LocalWorkGate(), () => state, read, () => { throw new Error("unexpected write"); });
  expect(() => command({ ...preview, guild: "23" })).toThrow("enabled server");
  expect(() => command({ ...preview, channel: "35" })).toThrow("No synced channel");
  const all = command({ ...preview, channel: "all" }).preview!;
  expect(all.stats).toMatchObject({ channels: 2, messages: 2, candidates: 2 });
  const single = command(preview).preview!;
  expect(single.stats).toMatchObject({ channels: 1, candidates: 1 });
  expect(() => command({ action: "start", id: all.id })).toThrow("expired");
  const start = { action: "start", id: single.id } as const;
  expect(() => command(start)).toThrow("Save a Discord bot token");
  setSecret(BOT_SECRET.name, "synthetic");
  expect(createReactionBackfill(new LocalWorkGate()).command({ action: "status" }).bot).toBe("store");
  setSyncState(state, "discord-api", { userId: "44" });
  expect(() => command(start)).toThrow("changed");
});

test("a stopped request cannot save, duplicate starts are refused and status never returns credentials", async () => {
  setSecret(BOT_SECRET.name, "synthetic-bot");
  const requested = Promise.withResolvers<void>();
  const service = createReactionBackfill(new LocalWorkGate(), () => state, read, read, async (url, options) => {
    expect(options.headers).toMatchObject({ Authorization: "Bot synthetic-bot" });
    if (!url.includes("/messages/")) return Response.json({ type: 0, id: "33", guild_id: "22" });
    requested.resolve();
    await new Promise(resolve => options.signal!.addEventListener("abort", resolve, { once: true }));
    return Response.json([{ id: "11", username: "Test" }]);
  });
  const id = service.command(preview).preview!.id;
  const start = { action: "start", id } as const;
  expect(service.command(start).run?.state).toBe("running");
  await requested.promise;
  await expect(service.access("22")).rejects.toThrow("already running");
  expect(() => service.command(start)).toThrow("already running");
  expect(() => service.command({ action: "stop", id: "wrong" })).toThrow("no longer active");
  service.command({ action: "stop", id });
  await service.stop();
  const result = service.command({ action: "status" });
  expect(JSON.stringify(result)).not.toContain("synthetic-bot");
  expect(result.run).toMatchObject({ state: "stopped", channel: "33", channelName: "general", stats: { saved: 0 } });
  expect(() => service.command(start)).toThrow("expired");
  expect(getSecretStatus(BOT_SECRET.name).source).toBe("store");
});

test("removing the bot cancels a queued save without waiting for another importer to commit", async () => {
  setSecret(BOT_SECRET.name, "synthetic");
  const gate = new LocalWorkGate();
  const release = Promise.withResolvers<void>();
  const importer = gate.run(() => release.promise);
  const queued = Promise.withResolvers<void>();
  const run = gate.run.bind(gate);
  spyOn(gate, "run").mockImplementation((work, signal) => {
    queued.resolve();
    return run(work, signal);
  });
  const service = createReactionBackfill(gate, () => state, read, read, async url => {
    if (!url.includes("/messages/")) return Response.json({ type: 0, id: "33", guild_id: "22" });
    return Response.json(url.includes("type=1") ? [] : [{ id: "11", username: "Test" }]);
  });
  try {
    const id = service.command(preview).preview!.id;
    service.command({ action: "start", id });
    await queued.promise;
    deleteSecret(BOT_SECRET.name);
    service.settingsChanged();
    expect(service.command({ action: "status" }).run?.state).toBe("stopping");
    await service.stop();
    expect(service.command({ action: "status" }).run).toMatchObject({ state: "stopped", stats: { saved: 0 } });
  } finally {
    release.resolve();
    await importer;
  }
});

test("access checks block competing requests, share cooldowns and stop the rejected bot until replaced", async () => {
  setSystemTime(new Date());
  setSecret(BOT_SECRET.name, "synthetic");
  const response = Promise.withResolvers<Response>();
  let calls = 0;
  const service = createReactionBackfill(new LocalWorkGate(), () => state, read, read, async () => {
    if (++calls === 1) return response.promise;
    if (calls === 2) return new Response(null, { status: 401 });
    return Response.json({ id: "22" });
  });
  const start = { action: "start", id: service.command(preview).preview!.id } as const;
  const check = service.access("22");
  expect(() => service.command(start)).toThrow("access check is already running");
  await expect(service.access("22")).rejects.toThrow("access check is already running");
  response.resolve(Response.json({ retry_after: 60 }, { status: 429, headers: { "Retry-After": "20" } }));
  await expect(check).rejects.toThrow("60 seconds");
  setSystemTime(new Date(Date.now() + 59_999));
  expect(() => service.command(start)).toThrow("rate limited");
  await expect(service.access("22")).rejects.toThrow("rate limited");
  expect(calls).toBe(1);

  setSystemTime(new Date(Date.now() + 1));
  await expect(service.access("22")).rejects.toThrow("rejected the bot token");
  service.settingsChanged();
  expect(() => service.command(start)).toThrow("rejected the bot token");
  await expect(service.access("22")).rejects.toThrow("rejected the bot token");
  expect(calls).toBe(2);
  setSecret(BOT_SECRET.name, "replacement");
  expect((await service.access("22")).access?.joined).toBe(true);
  expect(calls).toBe(3);
});

for (const { reason, attempts, seconds, message } of [
  { reason: "token rejection", attempts: 1, seconds: null, message: "rejected the bot token" },
  { reason: "long cooldown", attempts: 1, seconds: 400, message: "400 seconds" },
  { reason: "final retry", attempts: 5, seconds: 20, message: "20 seconds" },
]) {
  test(`a backfill's ${reason} also stops access checks and fresh starts`, async () => {
    setSystemTime(new Date());
    setSecret(BOT_SECRET.name, "synthetic");
    const connection = read();
    const closed = Promise.withResolvers<void>();
    const close = connection.close.bind(connection);
    spyOn(connection, "close").mockImplementation(() => { close(); closed.resolve(); });
    let calls = 0;
    const service = createReactionBackfill(new LocalWorkGate(), () => state, read, () => connection, async () => {
      calls++;
      if (seconds === null) return new Response(null, { status: 401 });
      if (calls < attempts) return Response.json({ retry_after: 1 }, { status: 429 });
      return Response.json({ retry_after: seconds }, {
        status: 429, headers: { "Retry-After": "10" },
      });
    }, async ms => { setSystemTime(new Date(Date.now() + ms)); });
    const start = () => service.command({ action: "start", id: service.command(preview).preview!.id });
    const run = start().run!;
    await closed.promise;
    expect(run.state).toBe("failed");
    expect(run.failure).toContain(reason === "final retry" ? "HTTP 429" : message);
    await expect(service.access("22")).rejects.toThrow(message);
    expect(start).toThrow(message);
    if (seconds !== null) {
      setSystemTime(new Date(Date.now() + 1));
      setSecret(BOT_SECRET.name, "synthetic");
      await expect(service.access("22")).rejects.toThrow("rate limited");
      expect(start).toThrow("rate limited");
    }
    expect(calls).toBe(attempts);
  });
}

test("server checks use the saved bot for enabled servers only and discard stale results", async () => {
  const service = createReactionBackfill(new LocalWorkGate(), () => state, read, read);
  const request = async (url: string, options: RequestInit) => {
    expect(url).toEndWith("/guilds/22");
    expect(options.headers).toMatchObject({ Authorization: "Bot synthetic" });
    return Response.json({ id: "22" });
  };
  await expect(service.access("22", { request })).rejects.toThrow("Save a Discord bot token");
  setSecret(BOT_SECRET.name, "synthetic");
  await expect(service.access("23", { request })).rejects.toThrow("enabled server");
  const result = await service.access("22", { request });
  expect(result).toEqual({ access: { joined: true, channels: [
    { id: "33", name: "general", thread: false },
    { id: "34", name: "Game night", thread: true },
  ] }, botRevision: getSecretStatus(BOT_SECRET.name).updatedAt });
  expect(service.command({ action: "status" }).botRevision).toBe(result.botRevision);
  const id = service.command(preview).preview!.id;
  await expect(service.access("22", { request: async () => {
    setSystemTime(new Date(Date.now() + 1000));
    setSecret(BOT_SECRET.name, "other");
    return Response.json({ id: "22" });
  } })).rejects.toThrow("token changed");
  expect(() => service.command({ action: "start", id })).toThrow("settings changed");
  await expect(service.access("22", { request: async () => {
    state.run("UPDATE sync_sources SET enabled = 0 WHERE source = 'discord'");
    return Response.json({ id: "22" });
  } })).rejects.toThrow("enabled server");
});

test("the picker and preview share the local server, account and channel restrictions", async () => {
  setSecret(BOT_SECRET.name, "synthetic");
  const service = createReactionBackfill(new LocalWorkGate(), () => state, read);
  const options = { request: async () => Response.json({ id: "22" }) };
  for (const [id, account, guild] of [["37", "12", "22"], ["38", "11", "24"], ["39", "11", "22"]]) {
    const raw = { _channel: { id, guild_id: guild, name: "Excluded" } };
    db.run(`INSERT INTO events(source, source_id, source_account, conversation_id, timestamp, title, type, raw_data)
      VALUES('discord', ?, ?, ?, '2024-04-01T00:00:00Z', 'Synthetic', 'message:guild', ?)`, [id, account, id, JSON.stringify(raw)]);
  }
  db.run("UPDATE events SET source_deleted_observed_at = '2024-05-01' WHERE source_id = '39'");
  db.run("UPDATE events SET raw_data = json_remove(raw_data, '$._channel.name') WHERE source_id = '33'");
  db.run("UPDATE events SET timestamp = '2024-04-02' WHERE source_id = '34'");
  expect((await service.access("22", options)).access).toEqual({ joined: true, channels: [
    { id: "34", name: "Game night", thread: true },
    { id: "33", name: "33", thread: false },
  ] });
  for (const channel of ["35", "37", "38", "39"]) {
    expect(() => service.command({ ...preview, channel })).toThrow("No synced channel");
  }
  state.run("UPDATE sync_sources SET settings = ?", [JSON.stringify({ guilds: { "22": { skip_discovery: true, exclude_channels: ["35"] } } })]);
  expect((await service.access("22", options)).access).toEqual({ joined: true, channels: [
    { id: "33", name: "33", thread: false },
  ] });
  expect(() => service.command({ ...preview, channel: "34" })).toThrow("No synced channel");
  state.run("UPDATE sync_sources SET settings = ?", [JSON.stringify({ guilds: { "22": { skip_discovery: true, channels: ["34"] } } })]);
  expect((await service.access("22", options)).access).toEqual({ joined: true, channels: [
    { id: "34", name: "Game night", thread: true },
  ] });
  expect(() => service.command(preview)).toThrow("No synced channel");
});

test("a hidden latest message neither discloses its channel name nor hides older visible history", async () => {
  setSecret(BOT_SECRET.name, "synthetic");
  const service = createReactionBackfill(new LocalWorkGate(), () => state, read);
  db.run("INSERT INTO contacts (id, display_name, hidden) VALUES (1, 'Hidden', 1)");
  db.run("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('discord', '99', 1)");
  db.run("UPDATE events SET people = '[\"discord:99\"]' WHERE source_id = '34'");
  db.run(`INSERT INTO events(source, source_id, source_account, conversation_id, timestamp, title, type, raw_data, people)
    VALUES('discord', '44', '11', '33', '2024-05-01T00:00:00Z', 'Hidden', 'message:guild', ?, '["discord:99"]')`,
    [JSON.stringify({ _channel: { id: "33", guild_id: "22", name: "Hidden" } })]);
  const { access } = await service.access("22", { request: async () => Response.json({ id: "22" }) });
  expect(access).toEqual({ joined: true, channels: [{ id: "33", name: "general", thread: false }] });
  expect(service.command(preview).preview?.stats.candidates).toBe(1);
});
