import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { type BotRequest, checkBotAccess, plan, executeBackfill } from "./reaction-backfill";

const scope = { account: "11", guild: "22", channel: "33", before: "2026-01-01" };
async function backfill(db: Database, selection: Omit<typeof scope, "channel"> & { channel?: string }, token?: string,
  request?: BotRequest, sleep?: (ms: number) => Promise<void>) {
  const preview = plan(db, { ...selection, channels: selection.channel ? [selection.channel] : ["33", "34"] });
  return token ? executeBackfill(db, preview, token, new AbortController().signal, undefined, request, sleep) : preview.stats;
}
const first = { count: 1, emoji: { name: "👍", id: null } };
const second = { count: 1, emoji: { name: "spark", id: "44" } };
const info = { type: 0, id: scope.channel, guild_id: scope.guild };
const alice = { id: "55", username: "alice", global_name: "Alice" };
let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  initDb(db);
});
afterEach(() => {
  setSystemTime();
  db.close();
});

function advance(ms: number) {
  setSystemTime(new Date(Date.now() + ms));
}

function insert(id: string, reactions: unknown[] = [first], channel = scope.channel, guild = scope.guild, account = scope.account) {
  db.prepare(`INSERT INTO events (source, source_account, source_id, type, timestamp, title, conversation_id, raw_data)
    VALUES ('discord', ?, ?, 'message:guild', '2025-01-02T12:00:00Z', 'Test', ?, ?)`)
    .run(account, id, channel, JSON.stringify({ id, _channel: { id: channel, guild_id: guild }, reactions, other: "keep" }));
}
function read(id: string) {
  const row = db.query<{ raw_data: string }, [string]>("SELECT raw_data FROM events WHERE source_id = ?").get(id);
  return JSON.parse(row!.raw_data);
}

test("preview isolates guild, account, channel, time, deletion and missing lists", async () => {
  insert("1", [first, { ...second, users: [] }]);
  insert("2", [first], "34");
  insert("3", [first], "35", "23");
  insert("4", [first], "33", "22", "12");
  insert("5");
  insert("6");
  insert("7");
  db.exec(`UPDATE events SET type='message:dm' WHERE source_id='5';
    UPDATE events SET source_deleted_observed_at='2025-01-03' WHERE source_id='6';
    UPDATE events SET timestamp='2026-01-01T00:00:00Z' WHERE source_id='7'`);
  const noNetwork = async () => { throw new Error("unexpected request"); };
  expect(await backfill(db, scope, undefined, noNetwork)).toMatchObject({ candidates: 1, channels: 1, saved: 0 });
  expect(await backfill(db, { ...scope, channel: undefined })).toMatchObject({ candidates: 2, channels: 2 });
  expect(read("1").reactions[0].users).toBeUndefined();
});

test("partial run resumes at the missing custom emoji and preserves stored users and fields", async () => {
  insert("1", [first, second, { ...first, users: [{ id: "88", name: "Existing" }] }]);
  const calls: string[] = [];
  const execute = () => backfill(db, scope, "synthetic", async (url, init) => {
    expect(init.headers).toMatchObject({ Authorization: "Bot synthetic" });
    expect(init.redirect).toBe("error");
    expect(url.startsWith("https://discord.com/api/v10/channels/33")).toBe(true);
    calls.push(url);
    if (!url.includes("/messages/")) return Response.json(info);
    if (calls.length === 4) return new Response(null, { status: 503 });
    return Response.json(url.includes("type=1") ? [] : [alice]);
  });
  await expect(execute()).rejects.toThrow("HTTP 503");
  expect(calls[1]).toContain(encodeURIComponent("👍"));
  expect(read("1").reactions[0].users).toEqual([{ id: "55", name: "Alice" }]);
  expect(await execute()).toMatchObject({ saved: 1 });
  expect(calls[5]).toContain("spark%3A44");
  expect(await execute()).toMatchObject({ candidates: 0 });
  expect(calls).toHaveLength(7);
  expect(read("1")).toMatchObject({ other: "keep", reactions: [
    { ...first, users_observed_at: expect.any(String) }, { ...second, users: [{ id: "55", name: "Alice" }] },
    { users: [{ id: "88", name: "Existing" }] },
  ] });
});

test("waits on rate limits, paginates and merges burst users", async () => {
  insert("1", [{ ...first, count: 102 }]);
  advance(0);
  const delays: number[] = [];
  let requests = 0;
  const stats = await backfill(db, scope, "synthetic", async url => {
    if (++requests === 1) return Response.json({ retry_after: 1.5 }, { status: 429, headers: { "Retry-After": "2" } });
    if (requests === 2) return Response.json(info, { headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "0.2" } });
    if (url.includes("type=1")) return Response.json([alice]);
    if (url.includes("after=100")) return Response.json([{ id: "101", username: "second" }]);
    return Response.json(Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), username: "sample" })));
  }, async ms => { delays.push(ms); advance(ms); });
  expect(stats.saved).toBe(1);
  expect(requests).toBe(5);
  expect(delays).toEqual([2000, 700]);
  expect(read("1").reactions[0].users).toHaveLength(101);
});

test("refuses cross-server channels, unavailable data, changed counts and concurrent updates", async () => {
  insert("1", [first, second]);
  insert("2");
  insert("3");
  insert("4");
  await expect(backfill(db, scope, "synthetic", async () => Response.json({ ...info, guild_id: "23" }))).rejects.toThrow("scope mismatch");
  const stats = await backfill(db, scope, "synthetic", async url => {
    if (!url.includes("/messages/")) return Response.json(info);
    if (url.includes("/1/")) return Response.json([alice, { id: "56", username: "another" }]);
    if (url.includes("/2/")) return new Response(null, { status: 404 });
    if (url.includes("/3/")) {
      db.exec("UPDATE events SET raw_data=json_set(raw_data, '$.reactions[0].users', json('[]')) WHERE source_id='3'");
      return Response.json(url.includes("type=1") ? [] : [alice]);
    }
    return new Response(null, { status: 403 });
  });
  expect(stats).toMatchObject({ changed: 2, unavailable: 1, raced: 1, denied: 1, saved: 0 });
  expect(read("3").reactions[0].users).toEqual([]);
  expect((await backfill(db, scope)).candidates).toBe(4);
});

test("malformed users, bot rejection and persistent throttling leave the stored reaction alone", async () => {
  insert("1");
  expect(await backfill(db, scope, "synthetic", async url =>
    Response.json(url.includes("/messages/") ? [{ username: "missing-id" }] : info))).toMatchObject({ invalid: 1 });
  await expect(backfill(db, scope, "synthetic", async () =>
    new Response(null, { status: 401 }))).rejects.toThrow("rejected the bot token");
  let retries = 0;
  await expect(backfill(db, scope, "synthetic", async () =>
    Response.json({ retry_after: 0.5 }, { status: 429 }), async ms => { retries++; advance(ms); })).rejects.toThrow("HTTP 429");
  expect(retries).toBe(4);
  expect(read("1").reactions).toEqual([first]);
});

test("a concurrent unrelated edit survives enrichment and a newly deleted message is skipped", async () => {
  insert("1");
  insert("2");
  const stats = await backfill(db, scope, "synthetic", async url => {
    if (!url.includes("/messages/")) return Response.json(info);
    if (url.includes("/1/")) db.exec("UPDATE events SET raw_data=json_set(raw_data, '$.other', 'edited') WHERE source_id='1'");
    else db.exec("UPDATE events SET source_deleted_observed_at='2026-01-08' WHERE source_id='2'");
    return Response.json(url.includes("type=1") ? [] : [alice]);
  });
  expect(stats).toMatchObject({ saved: 1, raced: 1 });
  expect(read("1").other).toBe("edited");
  expect(read("2").reactions).toEqual([first]);
});

test("unknown emoji does not block the next reaction", async () => {
  insert("1", [second, first]);
  const result = await backfill(db, scope, "synthetic", async url => {
    if (!url.includes("/messages/")) return Response.json(info);
    if (url.includes("spark")) return Response.json({ code: 10014 }, { status: 400 });
    return Response.json(url.includes("type=1") ? [] : [alice]);
  });
  expect(result).toMatchObject({ unavailable: 1, saved: 1 });
  await expect(backfill(db, { ...scope, before: "2999-01-01" }, "synthetic")).rejects.toThrow("cutoff");
  expect(read("1").reactions[0]).toEqual(second);
});

test("a forbidden channel leaves the next channel eligible after a fresh scope check", async () => {
  insert("1");
  insert("2");
  insert("3", [first], "34");
  const calls: string[] = [];
  const stats = await backfill(db, { ...scope, channel: undefined }, "synthetic", async url => {
    calls.push(url);
    if (!url.includes("/messages/")) return Response.json({ type: 0, id: url.split("/").at(-1), guild_id: "22" });
    return url.includes("/33/") ? new Response(null, { status: 403 }) : Response.json(url.includes("type=1") ? [] : [alice]);
  });
  expect(stats).toMatchObject({ denied: 2, saved: 1 });
  expect(calls).toHaveLength(5);
  expect(read("3").reactions[0].users).toEqual([{ id: "55", name: "Alice" }]);
});

test("a matching normal count cannot hide an additional burst reaction", async () => {
  insert("1");
  const result = await backfill(db, scope, "synthetic", async url =>
    Response.json(url.includes("/messages/") ? [alice] : info));
  expect(result).toMatchObject({ changed: 1, saved: 0 });
  expect(read("1").reactions).toEqual([first]);
});

test("retries a plain-text rate limit and an omitted-ID unicode emoji without its selector", async () => {
  insert("1", [{ emoji: { name: "❤️" }, count: 1 }]);
  advance(0);
  const delays: number[] = [];
  const result = await backfill(db, scope, "synthetic", async url => {
    if (!delays.length) return new Response("busy", { status: 429, headers: { "Retry-After": "1", "X-RateLimit-Reset-After": "bad" } });
    if (!url.includes("/messages/")) return Response.json(info);
    return Response.json(url.includes("%EF%B8%8F") || url.includes("type=1") ? [] : [alice]);
  }, async ms => { delays.push(ms); advance(ms); });
  expect(delays).toEqual([1000]);
  expect(result.saved).toBe(1);
});

test("does not look up reactors in a thread whose parent is excluded", async () => {
  insert("1");
  const task = plan(db, { ...scope, channels: ["33"], excluded: ["80"] });
  const stats = await executeBackfill(db, task, "synthetic", new AbortController().signal, undefined, async url => {
    expect(url.endsWith("/channels/33")).toBe(true);
    return Response.json({ ...info, type: 11, parent_id: "80" });
  });
  expect(stats).toMatchObject({ denied: 1, saved: 0 });
});

test("a missing proactive reset header paces the next request without dropping valid results", async () => {
  insert("1");
  advance(0);
  const delays: number[] = [];
  const result = await backfill(db, scope, "synthetic", async url => {
    if (!url.includes("/messages/")) return Response.json(info, { headers: { "X-RateLimit-Remaining": "0" } });
    return Response.json(url.includes("type=1") ? [] : [alice]);
  }, async ms => { delays.push(ms); advance(ms); });
  expect(delays).toEqual([1000]);
  expect(result.saved).toBe(1);
});

test("server access checks only ask Discord for the application ID when an invite is needed", async () => {
  for (const status of [200, 403, 404]) {
    const paths: string[] = [];
    const result = await checkBotAccess("22", "synthetic", { request: async (url, init) => {
      expect(init.headers).toMatchObject({ Authorization: "Bot synthetic" });
      expect(init.redirect).toBe("error");
      paths.push(url);
      if (paths.length === 2) return Response.json({ id: "77", name: "Example app" });
      return Response.json({ id: "22", name: "Example server" }, { status });
    } });
    expect(result).toEqual(status === 200 ? { joined: true } : { joined: false, applicationId: "77" });
    expect(paths).toEqual(["https://discord.com/api/v10/guilds/22",
      ...(status === 200 ? [] : ["https://discord.com/api/v10/applications/@me"])]);
  }
});

test("invalid tokens, mismatched servers and invalid application IDs never yield install details", async () => {
  for (const status of [401, 503]) {
    await expect(checkBotAccess("22", "synthetic", { request: async () => new Response(null, { status }) }))
      .rejects.toThrow(status === 401 ? "rejected the bot token" : "HTTP 503");
  }
  await expect(checkBotAccess("22", "synthetic", { request: async () => Response.json({ id: "23" }) })).rejects.toThrow();
  await expect(checkBotAccess("22", "synthetic", { request: async url => url.endsWith("@me")
    ? Response.json({ id: "77&permissions=8" }) : new Response(null, { status: 403 }) })).rejects.toThrow();
});

test("access checks stop on shutdown, expired deadlines and rate limits longer than the remaining time", async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    return Response.json({ retry_after: 120 }, { status: 429 });
  };
  await expect(checkBotAccess("22", "synthetic", { request, deadline: Date.now() })).rejects.toThrow("timed out");
  await expect(checkBotAccess("22", "synthetic", { request, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(calls).toBe(0);
  await expect(checkBotAccess("22", "synthetic", { request })).rejects.toThrow("120 seconds");
  expect(calls).toBe(1);
  for (const status of [401, 403, 404]) {
    await expect(checkBotAccess("22", "synthetic", {
      request: async url => new Response(null, { status: url.endsWith("@me") ? status : 403 }),
    })).rejects.toThrow(status === 401 ? "rejected the bot token" : "Could not verify");
  }
});
