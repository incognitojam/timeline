import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hono } from "hono";
import { withoutOAuthTokens } from "../backup/without-oauth-tokens";
import * as secrets from "../config/secrets";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../db/app-state";
import { wrapDatabase } from "../db/pool";
import { getDb } from "../db/schema";
import { DISCORD_SUBSCRIPTION, DISCORD_SUBSCRIPTIONS_KEY } from "../platforms/discord/shared/subscription";
import { deliverDiscordPosts } from "../platforms/discord/subscriptions";
import { upsertSyncSourcePatch } from "../sync/config";
import { authMiddleware } from "./auth";
import { discordSubscriptionRoutes } from "./discord-subscriptions";
import { app } from "./index";
import { createMcpHandler } from "./mcp-http";
import { createMcpToken, revokeMcpToken } from "./mcp-tokens";

const origin = "https://localhost";
const base = "https://relay.example.com/v1/hooks/0123456789abcdef";
const webhook = base + "/scheduled-task%3Acommand%3Asample/" + "x".repeat(43);
const headers = { authorization: "Basic " + btoa(":synthetic"), origin, "Content-Type": "application/json" };
const channel = "910000000000000001";
const thread = "910000000000000002";
const dm = "910000000000000003";
const guild = "900000000000000001";
const account = "test-sender";
const state = getAppStateDb();
const db = getDb();
const api = new Hono().use("/api/*", authMiddleware).route("/", discordSubscriptionRoutes(wrapDatabase(db), true));
const path = (id = thread) => origin + DISCORD_SUBSCRIPTION + "?conversationId=" + id;
const check = () => api.request(path(), { headers });
const start = (url = webhook, id = thread) => api.request(path(id), {
  headers, method: "POST", body: JSON.stringify({ webhook: url }),
});
const stop = (id: string) => api.request(path(), { headers, method: "DELETE", body: JSON.stringify({ stop: id }) });
const tick = () => deliverDiscordPosts(new AbortController().signal);
const future = "2099-01-03T00:00:01.000Z";

let messageId = 0;
function post(text: string, id = thread, time = future, who = "alice", batch = "discord-api-test") {
  const raw = {
    _channel: { guild_id: id === dm ? null : guild },
    content: text, author: { username: who }, attachments: [{ url: "https://private.example.com" }],
    referenced_message: { content: "private context" },
  };
  return db.prepare(`INSERT INTO events
    (source, source_id, source_account, type, timestamp, title, content, raw_data, conversation_id, people, import_batch)
    VALUES ('discord', ?, ?, ?, ?, 'Chat', ?, ?, ?, ?, ?)`).run(
    String(++messageId), account, id === dm ? "message:dm" : "message:guild", time, text,
    JSON.stringify(raw), id, JSON.stringify([`discord:${who}`]), batch,
  ).lastInsertRowid;
}

const saved = { AUTH_PASSWORD: process.env.AUTH_PASSWORD, DISCORD_TOKEN: process.env.DISCORD_TOKEN,
  TIMELINE_T3_WEBHOOK_BASE: process.env.TIMELINE_T3_WEBHOOK_BASE,
  TIMELINE_SYNC_ALERT_WEBHOOK: process.env.TIMELINE_SYNC_ALERT_WEBHOOK };

afterAll(() => db.close());

beforeEach(() => {
  process.env.AUTH_PASSWORD = "synthetic";
  process.env.DISCORD_TOKEN = "synthetic";
  delete process.env.TIMELINE_T3_WEBHOOK_BASE;
  process.env.TIMELINE_SYNC_ALERT_WEBHOOK = base + "/scheduled-task%3Aalerts/" + "y".repeat(43);

  upsertSyncSourcePatch("discord", { enabled: true, settings: { guilds: { [guild]: { name: "Study", mode: "full" } } } }, state);
  setSyncState(state, "discord-api", {
    userId: account, channelCursors: { [channel]: "1", [thread]: "999999", [dm]: "3" },
    knownDMChannelIds: [dm], threadParents: { [thread]: channel }, knownGuildThreadIds: { [guild]: [thread] },
  });
  post("existing");
  post("existing channel", channel);
  post("existing DM", dm);
});

afterEach(() => {
  for (const row of getSyncState<{ id: string }[]>(state, DISCORD_SUBSCRIPTIONS_KEY) ?? []) secrets.deleteSecret("discord-follow-" + row.id);
  deleteSyncState(state, DISCORD_SUBSCRIPTIONS_KEY);
  deleteSyncState(state, "discord-api");
  state.run("DELETE FROM sync_sources WHERE source='discord'");
  db.run("DELETE FROM events WHERE source='discord' AND source_account=?", [account]);
  db.run("DELETE FROM identities WHERE platform='discord' AND platform_id='hidden-poster'");
  db.run("DELETE FROM contacts WHERE display_name='Hidden Poster'");
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("only the signed-in owner can follow a synced server conversation on the trusted T3 tunnel", async () => {
  using send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  expect((await app.request(path())).status).toBe(401);
  expect((await app.request(path(), { headers })).headers.get("cache-control")).toContain("no-store");
  expect((await api.request(path(), { method: "POST", headers: { ...headers, origin: "https://other.example.com" } })).status).toBe(403);
  expect((await start(webhook, dm)).status).toBe(409);
  for (const url of [process.env.TIMELINE_SYNC_ALERT_WEBHOOK, webhook + "?extra", webhook.replace("0123", "9876"),
    webhook.replace("relay.", "other."), webhook.replace("https:", "http:")]) {
    expect((await start(url)).status).toBe(409);
  }
  delete process.env.TIMELINE_SYNC_ALERT_WEBHOOK;
  expect((await start(webhook, channel)).status).toBe(409);
  process.env.TIMELINE_T3_WEBHOOK_BASE = base;
  expect((await start(webhook, channel)).status).toBe(200);
  expect((await start(webhook, thread)).status).toBe(409);
  expect((await start(webhook, channel)).status).toBe(409);
  await tick();
  expect(send).not.toHaveBeenCalled();
});

test("only new visible posts from the chosen thread reach T3, without files, history or context", async () => {
  using send = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
  const created = await start();
  expect(created.status).toBe(200);
  expect(await created.text()).not.toContain(webhook);
  expect(JSON.stringify(getSyncState(state, DISCORD_SUBSCRIPTIONS_KEY))).not.toContain(webhook);
  expect(Buffer.from(withoutOAuthTokens(state.serialize())).includes(DISCORD_SUBSCRIPTIONS_KEY)).toBe(false);
  post("backfill", thread, "2020-01-01T00:00:00Z");
  post("parent", channel);
  post("old export", thread, future, "alice", "inbox");
  post("first");
  const hidden = db.run("INSERT INTO contacts (display_name, hidden) VALUES ('Hidden Poster',1)").lastInsertRowid;
  db.run("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('discord','hidden-poster',?)", [hidden]);
  post("private", thread, future, "hidden-poster");
  db.run("UPDATE events SET source_deleted_observed_at=datetime('now') WHERE id=?", [post("deleted")]);
  post("second");
  post("also private", thread, future, "hidden-poster");
  await tick();
  db.run("UPDATE contacts SET hidden=0 WHERE id=?", [hidden]);
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(webhook, expect.objectContaining({ redirect: "error", method: "POST" }));
  expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({
    deliveryId: expect.any(String), messages: ["first", "second"].map(text => ({ time: future, author: "alice", text })),
  });
  expect(await (await check()).json()).toMatchObject({ lastAccepted: expect.any(String), problem: null });
});

test("failed deliveries retain a stable replay key, keep later posts separate and respect sync settings", async () => {
  using send = spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error(webhook)).mockResolvedValue(new Response(null, { status: 202 }));
  expect((await start()).status).toBe(200);
  post("pending");
  await tick();
  const status = await (await check()).text();
  expect(status).toContain("retry");
  expect(status).not.toContain(webhook);
  post("later");
  upsertSyncSourcePatch("discord", { enabled: false }, state);
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  upsertSyncSourcePatch("discord", { enabled: true }, state);
  await tick();
  await tick();
  const bodies = send.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
  expect(bodies[1]).toEqual(bodies[0]);
  expect(bodies[2].deliveryId).not.toBe(bodies[1].deliveryId);
  expect(bodies[2].messages).toEqual([{ time: future, author: "alice", text: "later" }]);
});

test("unhiding a poster cannot expand a retry or replay a hidden-only batch", async () => {
  using send = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response(null, { status: 202 }));
  expect((await start()).status).toBe(200);
  const hidden = db.run("INSERT INTO contacts (display_name, hidden) VALUES ('Hidden Poster',1)").lastInsertRowid;
  db.run("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('discord','hidden-poster',?)", [hidden]);
  post("hidden", thread, future, "hidden-poster");
  post("visible");
  await tick();
  db.run("UPDATE contacts SET hidden=0 WHERE id=?", [hidden]);
  await tick();
  expect(send.mock.calls[1]?.[1]?.body).toEqual(send.mock.calls[0]?.[1]?.body);
  db.run("UPDATE contacts SET hidden=1 WHERE id=?", [hidden]);
  db.run("UPDATE events SET people=? WHERE source_account=?", [JSON.stringify(["discord:hidden-poster"]), account]);
  post("hidden only", thread, future, "hidden-poster");
  await tick();
  db.run("UPDATE contacts SET hidden=0 WHERE id=?", [hidden]);
  await tick();
  expect(send).toHaveBeenCalledTimes(2);
});

test("respects parent exclusions and waits for saved sync progress, then stops retrying a gone task", async () => {
  using send = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
  const exclude = (ids: string[]) => upsertSyncSourcePatch("discord", {
    settings: { guilds: { [guild]: { mode: "full", exclude_channels: ids } } },
  }, state);
  exclude([channel]);
  expect((await start()).status).toBe(409);
  exclude([]);
  expect((await start()).status).toBe(200);
  post("new post");
  exclude([channel]);
  await tick();
  exclude([]);
  const initial = getSyncState<object>(state, "discord-api");
  setSyncState(state, "discord-api", { ...initial, channelCursors: { [thread]: "1" } });
  await tick();
  expect(send).not.toHaveBeenCalled();
  setSyncState(state, "discord-api", initial);
  await tick();
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await (await check()).text()).toContain("connect a new task");
});

test("webhook cleanup failure cannot undo a stop", async () => {
  const { id } = await (await start()).json() as { id: string };
  using send = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected"));
  {
    using cleanup = spyOn(secrets, "deleteSecret").mockImplementation(() => { throw new Error("read-only"); });
    expect((await stop(id)).status).toBe(200);
    expect(cleanup).toHaveBeenCalledTimes(1);
  }
  post("new");
  await tick();
  expect(send).not.toHaveBeenCalled();
  secrets.deleteSecret("discord-follow-" + id);
});

test("stopping during a delivery cannot bring the subscription back", async () => {
  const sent = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  using send = spyOn(globalThis, "fetch").mockImplementation(Object.assign(() => {
    sent.resolve();
    return response.promise;
  }, { preconnect: fetch.preconnect }));
  const { id } = await (await start()).json() as { id: string };
  post("in flight");
  const pending = tick();
  await sent.promise;
  expect((await stop("stale")).status).toBe(409);
  expect((await stop(id)).status).toBe(200);
  response.resolve(new Response(null, { status: 202 }));
  await pending;
  post("no longer following");
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await (await check()).json()).toEqual({ active: false });
});

test("a private T3 handoff needs a fresh owner decision and never records the secret", async () => {
  const { handleMcpRequest } = createMcpHandler(wrapDatabase(db), { schedulerEnabled: true });
  const name = "prepare_discord_follow";
  const client = new Client({ name: "test", version: "1" });
  const token = createMcpToken({ label: "discord-pairing", readOnly: false, tailnetOnly: true });
  const transport = new StreamableHTTPClientTransport(new URL("http://timeline.example.com/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token.token, "X-Forwarded-Proto": "https" } },
    fetch: (url, init) => handleMcpRequest(new Request(url, init)),
  });
  await client.connect(transport);
  const event_id = Number(post("anchor"));
  const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const review = async (urlForTask = webhook) => {
    const result = await call({ event_id, webhook_url: urlForTask, chat_title: "Exam planning" });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain(webhook);
    const content = result.content as { text: string }[];
    const url = new URL(content[0].text.split("\n").at(-1)!);
    expect(url.origin + url.pathname).toBe("https://timeline.example.com/conversation/discord/" + thread);
    return url.searchParams.get("follow")!;
  };
  const approve = (approve: string, id = thread) => api.request(path(id), {
    headers, method: "POST", body: JSON.stringify({ approve }),
  });
  try {
    expect(JSON.stringify(await call({ event_id }))).toContain("{{body.deliveryId}}");
    expect((await call({ event_id: Number(post("private", dm)) })).isError).toBe(true);
    expect((await call({ event_id: "bad", webhook_url: webhook })).isError).toBe(true);
    expect((await call({ event_id, chat_title: "Test" })).isError).toBe(true);
    const downgrade = await handleMcpRequest(new Request("http://timeline.example.com/mcp", {
      method: "POST", headers: { "Mcp-Session-Id": transport.sessionId!, Authorization: "Bearer " + token.token },
    }));
    expect(downgrade.status).toBe(404);
    const typo = "timeline_" + name;
    expect((await client.callTool({ name: typo, arguments: { event_id, webhook_url: webhook } })).isError).toBe(true);
    expect(state.query("SELECT args_json, result_text FROM mcp_tool_calls WHERE tool_name = ?").get(typo))
      .toEqual({ args_json: null, result_text: null });
    expect((await call({ event_id, chat_title: "Test", webhook_url: webhook.replace("relay", "other") })).isError).toBe(true);
    expect((await call({ event_id, chat_title: webhook, webhook_url: webhook })).isError).toBe(true);
    const first = await review();
    const link = path() + "&follow=" + first;
    expect((await api.request(link)).status).toBe(401);
    expect(await (await api.request(link, { headers })).json()).toEqual({ chat: "Exam planning", task: "3Asample" });
    expect((await approve(first, channel)).status).toBe(409);
    expect((await api.request(path(), { method: "POST", headers: { ...headers, origin: "https://elsewhere.example.com" },
      body: JSON.stringify({ approve: first }) })).status).toBe(403);
    expect((await api.request(path(), { method: "DELETE", headers, body: JSON.stringify({ decline: first }) })).status).toBe(200);
    expect((await approve(first)).status).toBe(409);
    const second = await review();
    expect((await call({ event_id, webhook_url: webhook, chat_title: "Exam planning" })).isError).toBe(true);
    const parallel = await review(webhook.replace("sample", "parallel"));
    using send = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
    post("before approval");
    await tick();
    expect(send).not.toHaveBeenCalled();
    const response = await approve(second);
    expect(response.status).toBe(200);
    const active = await response.json();
    expect(active.active).toBe(true);
    post("approved");
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    const body = String(send.mock.calls[0]?.[1]?.body);
    expect(body).toContain("approved");
    expect(body).not.toContain("before approval");
    expect((await stop(active.id)).status).toBe(200);
    expect((await approve(second)).status).toBe(409);
    expect((await approve(parallel)).status).toBe(409);
    const old = await review();
    {
      const later = Date.now() + 601_000;
      using clock = spyOn(Date, "now").mockReturnValue(later);
      expect((await approve(old)).status).toBe(409);
    }
    const revoked = await review(webhook.replace("sample", "revoked"));
    const rows = state.query("SELECT args_json, result_text FROM mcp_tool_calls WHERE tool_name = ?").all(name);
    expect(rows.length).toBeGreaterThanOrEqual(9);
    for (const row of rows) expect(row).toEqual({ args_json: null, result_text: null });
    revokeMcpToken(String(token.id));
    expect((await approve(revoked)).status).toBe(409);
  } finally {
    await client.close();
    revokeMcpToken(String(token.id));
  }
});

test("a configured HTTPS review link does not enable pairing on remote HTTP or read-only sessions", async () => {
  const api = createMcpHandler(wrapDatabase(db), { schedulerEnabled: true, publicUrl: "https://timeline.example.com" });
  for (const readOnly of [true, false]) {
    const { id, token } = createMcpToken({ label: "discord-transport", readOnly, tailnetOnly: true });
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL((readOnly ? "https" : "http") + "://timeline.example.com/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + token } },
      fetch: (url, init) => api.handleMcpRequest(new Request(url, init)),
    });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(tool => tool.name)).not.toContain("prepare_discord_follow");
      expect((await client.callTool({ name: "prepare_discord_follow", arguments: { event_id: 1 } })).isError).toBe(true);
    } finally {
      await client.close();
      revokeMcpToken(String(id));
    }
  }
});
