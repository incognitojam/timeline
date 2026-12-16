import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { deleteSecret, getSecretStatus, setSecret } from "../../config/secrets";
import { initAppStateDb, setSyncState } from "../../db/app-state";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { LocalWorkGate } from "../../jobs/local-work";
import { createReactionBackfill } from "./backfill-worker";
import { executeBackfill } from "./reaction-backfill";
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
    const raw = { id: channel, _channel: { id: channel, guild_id: "22" }, reactions: [{ count: 1, emoji: { name: "⚡" } }] };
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
  const service = createReactionBackfill(new LocalWorkGate(), () => state, read, read, async (connection, batch, token, signal, gate) => {
    expect(token).toBe("synthetic-bot");
    return executeBackfill(connection, batch, token, signal, gate, async (url, options) => {
      if (!url.includes("/messages/")) return Response.json({ type: 0, id: "33", guild_id: "22" });
      requested.resolve();
      await new Promise(resolve => options.signal!.addEventListener("abort", resolve, { once: true }));
      return Response.json([{ id: "11", username: "Test" }]);
    });
  });
  const id = service.command(preview).preview!.id;
  const start = { action: "start", id } as const;
  expect(service.command(start).run?.state).toBe("running");
  await requested.promise;
  expect(() => service.command(start)).toThrow("already running");
  expect(() => service.command({ action: "stop", id: "wrong" })).toThrow("no longer active");
  service.command({ action: "stop", id });
  await service.stop();
  const result = service.command({ action: "status" });
  expect(JSON.stringify(result)).not.toContain("synthetic-bot");
  expect(result.run).toMatchObject({ state: "stopped", stats: { saved: 0 } });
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
  const service = createReactionBackfill(gate, () => state, read, read, (connection, batch, token, signal, local) =>
    executeBackfill(connection, batch, token, signal, local, async url => {
      if (!url.includes("/messages/")) return Response.json({ type: 0, id: "33", guild_id: "22" });
      return Response.json(url.includes("type=1") ? [] : [{ id: "11", username: "Test" }]);
    }));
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
  expect(result).toEqual({ access: { joined: true }, botRevision: getSecretStatus(BOT_SECRET.name).updatedAt });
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
