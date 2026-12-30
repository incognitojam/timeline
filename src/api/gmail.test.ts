import { deliverGmailSubscriptions } from "../workspaces/subscriptions";
import { DISCORD_SUBSCRIPTIONS_KEY } from "../platforms/discord/shared/subscription";
import { T3_FOLLOWS } from "../shared/t3-integration";
import { deleteSecret, setSecret } from "../config/secrets";
import { fakeT3 } from "../testing/t3";
import { T3_SECRET } from "../workspaces/t3-client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpToken, revokeMcpToken } from "./mcp-tokens";
import { GMAIL_SEARCH_TOOL } from "../platforms/google/gmail/shared/search";
import { REPLY_CHAR_BUDGET } from "../mcp-tools";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { withoutOAuthTokens } from "../backup/without-oauth-tokens";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../db/app-state";
import { getDb } from "../db/schema";
import { disconnectGmail, gmailGrant, gmailRoot } from "../platforms/google/gmail/auth";
import { readCache } from "../platforms/google/gmail/preview";
import { GMAIL_CONNECT, OAUTH_WEB_CALLBACK } from "../shared/oauth";
import { getSyncSourceRow } from "../sync/config";
import { runSourceOnce } from "../sync/once";
import { app, fetchApiRequest } from "./index";

const originalFetch = globalThis.fetch;
const password = process.env.AUTH_PASSWORD;
const origin = "https://localhost";
const authorization = "Basic " + btoa(":synthetic");
const scope = "https://www.googleapis.com/auth/gmail.readonly";
const account = "alex@example.com";
const other = "alice@example.com";
const request = (path: string) => app.request(origin + path, { headers: { authorization } });
const post = (path: string, body = {}) => app.request(origin + path, {
  method: "POST", headers: { origin, authorization, "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const preview = () => request("/api/gmail/preview");
const sync = async () => (await runSourceOnce("gmail")).result;

beforeEach(() => { process.env.AUTH_PASSWORD = "synthetic"; });
afterEach(() => {
  disconnectGmail();
  if (password === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = password;
  globalThis.fetch = originalFetch;
});

async function connect(emailAddress = account, scopeGranted = scope) {
  const r = await post(GMAIL_CONNECT, { client: { web: {
    client_id: "gmail.apps.googleusercontent.com", client_secret: "test-secret",
  } } });
  expect(r.status).toBe(200);
  const params = new URL((await r.json()).url).searchParams;
  expect(params.get("scope")).toBe(scope);
  expect(params.get("code_challenge_method")).toBe("S256");
  const cookie = r.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
  globalThis.fetch = (async input => {
    if (String(input) === "https://oauth2.googleapis.com/token") return Response.json({
      access_token: emailAddress === account ? "test-access" : "test-access-b", refresh_token: "test-refresh", expires_in: 3600, scope: scopeGranted,
    });
    if (String(input) === gmailRoot + "profile?fields=emailAddress") return Response.json({ emailAddress });
    throw new Error("Unexpected request");
  }) as typeof fetch;
  const callback = await app.request(origin + OAUTH_WEB_CALLBACK + "?code=demo&state=" + params.get("state"), {
    headers: { cookie, "Sec-Fetch-Site": "cross-site" },
  });
  return callback.headers.get("Location");
}

const now = Date.now() - 1000;
function message(sent: boolean, snippet: string, extra: Record<string, string> = {}) {
  return {
    internalDate: String(sent ? now - 1000 : now), labelIds: sent ? ["SENT"] : ["INBOX"], snippet,
    payload: { headers: Object.entries({
      From: sent ? account : other, To: sent ? other : account, Subject: "=?UTF-8?Q?Caf=C3=A9?=", ...extra,
    }).map(([name, value]) => ({ name, value })), body: { data: "excluded-body" } },
  };
}

function mailbox() {
  const calls: URL[] = [];
  const state = { revision: "1", future: false, fail: false, removed: false };
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    calls.push(url);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-access");
    const ref = { id: "abc123", historyId: state.revision };
    if (url.pathname.endsWith("/threads")) return Response.json(state.removed ? {} : { threads: [ref] });
    if (state.fail) return new Response("sensitive provider error", { status: 503 });
    return Response.json({ ...ref, messages: [
      message(true, "I&#39;ll bring coffee &amp; the map"),
      { ...message(false, "Trail map " + state.revision, { Cc: '"Lee, Sam" <sám@example.com>' }), internalDate: String(state.future ? now + 86400000 : now) },
      message(false, "automated reply", { "Auto-Submitted": "auto-replied" }),
      message(false, "automated update", { From: "no-reply@example.com" }),
      message(false, "newsletter", { "List-Id": "newsletter" }),
      { ...message(false, "old reply"), internalDate: String(now - 31 * 86400000) },
      { ...message(false, "unsafe draft"), labelIds: ["DRAFT"] },
      { ...message(false, "removed mail"), labelIds: ["TRASH"] },
    ] });
  }) as typeof fetch;
  return { calls, state };
}

test("Gmail requires owner sign-in, exact read access and the same account on reconnect", async () => {
  expect((await app.request(origin + "/api/gmail/preview")).status).toBe(401);
  expect(await connect(account, scope + " other")).toContain("=failed");
  expect(gmailGrant()).toBeNull();
  expect(await connect()).toBe("/sync/gmail?tab=settings&connection=connected");
  expect(await connect(other)).toContain("=account");
  expect(gmailGrant()?.account).toBe(account);
  expect(await (await request("/api/sync/sources")).text()).not.toMatch(/test-secret|test-access|alex@example/);
});

test("private Gmail preview reuses unchanged threads and excludes mail from events and backup copies", async () => {
  await connect();
  const { calls, state } = mailbox();
  const run = await runSourceOnce("gmail");
  expect(run.result).toMatchObject({ success: true, metadata: { threads: 1 } });
  expect(run.events.inserted.count).toBe(0);
  expect(calls[0].searchParams.get("q")).toMatch(/^in:sent after:\d+$/);
  expect(calls[1].searchParams.get("fields")).not.toMatch(/body|parts/);
  const res = await preview();
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  const thread = (await res.json()).threads[0];
  expect(thread.subject).toBe("Café");
  expect(thread.messages.map((m: { excerpt: string }) => m.excerpt)).toEqual(["I'll bring coffee & the map", "Trail map 1"]);
  expect(thread.messages[1].to).toContain("Lee, Sam <sám@example.com>");
  expect(JSON.stringify(readCache())).not.toContain("excluded-body");
  const backup = Buffer.from(withoutOAuthTokens(getAppStateDb().serialize()));
  expect(backup.includes("footbridge")).toBe(false);
  expect(backup.includes("test-secret")).toBe(false);
  const day = new Date(now).toISOString().slice(0, 10);
  const timeline = await (await request("/api/day?view=timeline&date=" + day)).json();
  expect(timeline.gmailAvailable).toBe(true);
  expect(JSON.stringify(timeline)).not.toContain("footbridge");
  expect((await (await request("/api/gmail/preview?date=" + day)).json()).threads).toHaveLength(1);
  expect((await (await request("/api/gmail/preview?date=2000-01-01")).json()).threads).toHaveLength(0);
  await sync();
  expect(calls).toHaveLength(3);
  state.revision = "2";
  state.fail = true;
  const result = await sync();
  expect(result?.success).toBe(false);
  expect(result?.error).not.toContain("sensitive");
  expect(await (await preview()).text()).toContain("Trail map 1");
  state.fail = false;
  await sync();
  expect(await (await preview()).text()).toContain("Trail map 2");
  state.removed = true;
  await sync();
  expect(readCache()?.threads).toHaveLength(0);
});

test("hiding any matched participant removes the full thread immediately and disconnect clears private state", async () => {
  await connect();
  mailbox();
  await sync();
  const db = getDb();
  const id = db.prepare("INSERT INTO contacts (display_name) VALUES ('Walk coordinator')").run().lastInsertRowid;
  try {
    db.prepare("INSERT INTO identities (contact_id, platform, platform_id) VALUES (?, 'google-calendar', 'SÁM@example.com')").run(id);
    expect(await (await preview()).text()).toContain("Walk coordinator");
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(id);
    expect((await (await preview()).json()).threads).toHaveLength(0);
    db.prepare("UPDATE contacts SET hidden = 0 WHERE id = ?").run(id);
    expect((await (await preview()).json()).threads).toHaveLength(1);
    expect((await post("/api/sync/sources/gmail/disconnect")).status).toBe(204);
    expect(gmailGrant()).toBeNull();
    expect(getSyncSourceRow("gmail", getAppStateDb())?.enabled).toBe(0);
    expect(readCache()).toBeNull();
  } finally {
    db.prepare("DELETE FROM identities WHERE contact_id = ?").run(id);
    db.prepare("DELETE FROM contacts WHERE id = ?").run(id);
    db.close();
  }
});

test("Gmail defers after a rate limit and never repopulates a disconnected preview", async () => {
  await connect();
  let requests = 0;
  globalThis.fetch = (async input => {
    expect(String(input)).toStartWith(gmailRoot);
    requests++;
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  }) as typeof fetch;
  expect((await sync())?.success).toBe(false);
  expect((await sync())?.skipped).toBe(true);
  expect(requests).toBe(1);
  disconnectGmail();
  await connect();
  globalThis.fetch = (async input => {
    if (String(input).includes("/threads?")) return Response.json({ threads: [{ id: "abc" }] });
    disconnectGmail();
    return Response.json({ id: "abc", messages: [message(true, "late result")] });
  }) as typeof fetch;
  expect((await sync())?.success).toBe(false);
  expect(readCache()).toBeNull();
});

test("incoming mail alone is insufficient, and a thread removed during refresh is skipped", async () => {
  await connect();
  globalThis.fetch = (async input => {
    if (String(input).includes("/threads?")) return Response.json({ threads: [{ id: "abc" }, { id: "def" }] });
    if (String(input).includes("/threads/def")) return new Response(null, { status: 404 });
    return Response.json({ id: "abc", messages: [message(false, "incoming"), message(true, "automated", { Precedence: "bulk" })] });
  }) as typeof fetch;
  expect((await sync())?.success).toBe(true);
  expect(readCache()?.threads).toHaveLength(0);
});

test("a reply arriving during sync does not get lost on the next unchanged listing", async () => {
  await connect();
  const { state } = mailbox();
  state.future = true;
  await sync();
  expect(await (await preview()).text()).not.toContain("Trail map");
  state.future = false;
  await sync();
  expect(await (await preview()).text()).toContain("Trail map");
});

test("an old refresh cannot read a replacement mailbox after disconnect", async () => {
  await connect();
  setSyncState(getAppStateDb(), "gmail", { ...gmailGrant(), expires_at: 0 });
  const started = Promise.withResolvers<void>();
  const token = Promise.withResolvers<Response>();
  let reads = 0;
  globalThis.fetch = (async input => {
    if (String(input) === "https://oauth2.googleapis.com/token") {
      started.resolve();
      return token.promise;
    }
    reads++;
    return Response.json({});
  }) as typeof fetch;
  const previous = globalThis.fetch;
  const running = sync();
  await started.promise;
  disconnectGmail();
  expect(await connect(other)).toContain("=connected");
  globalThis.fetch = previous;
  token.resolve(Response.json({ access_token: "test-access-new", expires_in: 3600, scope }));
  expect((await running)?.success).toBe(false);
  expect(reads).toBe(0);
  expect(gmailGrant()?.account).toBe(other);
  expect(readCache()).toBeNull();
});

async function searchClient(token: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
    requestInit: { headers: { ...headers, Authorization: "Bearer " + token } },
    fetch: async (url, init) => app.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: GMAIL_SEARCH_TOOL, arguments: args });
    return { text: (result.content as { text: string }[])[0].text, error: !!result.isError };
  };
  return {
    call, close: () => client.close(), list: () => client.listTools(),
    async start() {
      const result = await call({ purpose: "Find invoices", query: "subject:brakes" });
      expect(result.error).toBeFalse();
      const link = new URL(result.text.split("\n").at(-1)!);
      expect(link.origin + link.pathname).toBe(origin + "/gmail/review");
      const pickup = result.text.match(/Private pickup: ([\w-]+)/)![1];
      expect(link.href).not.toContain(pickup);
      return { id: link.hash.slice(1), pickup };
    },
  };
}

const reviewPath = "/api/gmail/review";
const review = (id: string, action: string, selected?: string[]) => post(reviewPath, { id, action, selected });

test("read-only and public MCP sessions cannot request Gmail searches", async () => {
  await connect();
  for (const readOnly of [true, false]) {
    const token = createMcpToken({ label: "Mail transport", readOnly, tailnetOnly: false });
    const client = await searchClient(token.token, readOnly ? {} : { "Tailscale-Funnel-Request": "?1" });
    try {
      expect((await client.list()).tools.map(t => t.name)).not.toContain(GMAIL_SEARCH_TOOL);
      expect((await client.call({ purpose: "Find invoices", query: "subject:brakes" })).error).toBeTrue();
    } finally {
      await client.close();
      revokeMcpToken(String(token.id));
    }
  }
});

test("Gmail searches once on owner approval and releases only selected excerpts to the original MCP session", async () => {
  await connect();
  const token = createMcpToken({ label: "Mail test", readOnly: false, tailnetOnly: true });
  const first = await searchClient(token.token);
  const second = await searchClient(token.token);
  const calls: URL[] = [];
  globalThis.fetch = (async input => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.pathname.endsWith("/messages")) return Response.json({
      messages: ["receipt", "other", "trash"].map(id => ({ id })), nextPageToken: "private-page",
    });
    const id = url.pathname.split("/").at(-1);
    const item = {
      ...message(false, id === "receipt" ? "Brake pads" : "Other purchase", {
        From: "noreply@example.com", Bcc: "private@example.com", "Auto-Submitted": "auto-generated",
      }), labelIds: id === "trash" ? ["TRASH"] : ["INBOX"], internalDate: "1640995200000", id, threadId: "privateThread",
    };
    return Response.json({ ...item, payload: { ...item.payload, mimeType: "text/plain", body: {
      data: Buffer.from("Full invoice").toString("base64url"),
    } } });
  }) as typeof fetch;
  try {
    expect((await first.call({ query: 1, purpose: "private" })).error).toBeTrue();
    expect((await first.call({ query: "from:store\n", purpose: "private" })).error).toBeTrue();
    expect((await first.call({ query: "receipt", purpose: "Find my ❤️ receipt" })).text).toContain("invisible characters");
    const { id, pickup } = await first.start();
    expect((await app.request(origin + reviewPath, { method: "POST" })).status).toBe(401);
    expect((await app.request(origin + reviewPath, {
      method: "POST", headers: { authorization, origin: "https://other.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ id, action: "search" }),
    })).status).toBe(403);
    const details = await review(id, "review");
    expect(details.headers.get("cache-control")).toContain("no-store");
    expect(await details.json()).toMatchObject({ account, query: "subject:brakes", connection: "Mail test" });
    expect((await review(id, "share", [crypto.randomUUID()])).status).toBe(409);
    expect(calls).toHaveLength(0);
    const pending = await first.call({ pickup });
    const searches = await Promise.all([review(id, "search"), review(id, "search")]);
    // Either request can claim the search first.
    const [search] = searches.sort((a, b) => a.status - b.status);
    expect(searches.map(r => r.status)).toEqual([200, 409]);
    expect(calls).toHaveLength(4);
    expect(calls[0].searchParams.get("q")).toBe("subject:brakes");
    expect(calls[1].searchParams.get("fields")).not.toMatch(/body|parts/);
    const { results } = await search.json();
    expect(results.items).toHaveLength(2);
    expect(results.more).toBeTrue();
    expect(JSON.stringify(results)).not.toMatch(/private|excluded-body/);
    expect(await first.call({ pickup })).toEqual(pending);
    const chosen = results.items[0].id;
    expect((await review(id, "preview", [chosen, chosen])).status).toBe(400);
    expect(calls).toHaveLength(4);
    const preview = await review(id, "preview", [chosen]);
    expect(preview.headers.get("cache-control")).toContain("no-store");
    const visible = (await preview.json()).results.items;
    expect(visible).toHaveLength(1);
    expect(visible[0].body.text).toBe("Full invoice");
    expect(visible[0].body.id).not.toBe(chosen);
    expect(calls.slice(4).map(url => url.pathname.split("/").at(-1))).toEqual(["receipt"]);
    expect(await (await review(id, "review")).text()).not.toContain("Full invoice");
    expect(await first.call({ pickup })).toEqual(pending);
    expect((await review(id, "share", [chosen, visible[0].body.id])).status).toBe(400);
    expect((await review(id, "share", [chosen, chosen])).status).toBe(400);
    expect((await review(id, "share", [crypto.randomUUID()])).status).toBe(400);
    const shared = await (await review(id, "share", [chosen])).json();
    expect(shared.choices).toBeUndefined();
    expect((await review(id, "follow", [chosen])).status).toBe(410);
    expect(await (await review(id, "review")).json()).toMatchObject({ waiting: true });
    expect((await second.call({ pickup })).error).toBeTrue();
    expect((await first.call({ pickup: id })).error).toBeTrue();
    const result = await first.call({ pickup });
    expect(result.text).toContain("Brake pads");
    expect(result.text).not.toMatch(/Full invoice|Other purchase|private|excluded-body|receipt|to"|alex@/);
    expect((await first.call({ pickup })).error).toBeTrue();
    expect((await review(id, "review")).status).toBe(410);
    expect(readCache()).toBeNull();
    const rows = getAppStateDb().query("SELECT args_json, result_text FROM mcp_tool_calls WHERE tool_name = ?").all(GMAIL_SEARCH_TOOL);
    expect(rows.length).toBeGreaterThanOrEqual(9);
    for (const row of rows) expect(row).toEqual({ args_json: null, result_text: null });
  } finally {
    await Promise.all([first.close(), second.close()]);
    revokeMcpToken(String(token.id));
  }
});

test("previewed mail is bound to its selection, rechecked and collected only once", async () => {
  await connect();
  const token = createMcpToken({ label: "Mail text", readOnly: false, tailnetOnly: true });
  const client = await searchClient(token.token);
  let changed = false;
  let loads = 0;
  globalThis.fetch = (async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/messages")) return Response.json({ messages: [{ id: "first" }, { id: "other" }] });
    const id = url.pathname.split("/").at(-1);
    const item = message(false, id === "first" ? "Thank you" : "Second excerpt");
    if (url.searchParams.get("format") !== "full") return Response.json({ ...item, id });
    loads++;
    if (changed && id === "other") return new Response("private", { status: 404 });
    const data = Buffer.from("<p>Valve &amp; gasket</p><img src='private'>").toString("base64url");
    return Response.json({ ...item, id, labelIds: changed ? ["TRASH"] : ["INBOX"],
      payload: { headers: item.payload.headers, mimeType: "text/html", body: id === "first" ? { data } : { attachmentId: "private" } } });
  }) as typeof fetch;
  try {
    const { id, pickup } = await client.start();
    const { items } = (await (await review(id, "search")).json()).results;
    const ids = [items[0].id, items[1].id];
    const load = () => review(id, "preview", ids);
    const text = (await (await load()).json()).results.items;
    expect(text[0].body.text).toBe("Valve & gasket");
    expect(text[1].body).toBeNull();
    expect((await (await load()).json()).results.items).toEqual(text);
    expect(loads).toBe(2);
    const other = await client.start();
    const otherId = (await (await review(other.id, "search")).json()).results.items[0].id;
    expect((await review(other.id, "share", [text[0].body.id])).status).toBe(400);
    changed = true;
    const stale = await review(other.id, "preview", [otherId]);
    expect(stale.status).toBe(502);
    expect(await stale.text()).not.toMatch(/Valve|private/);
    const deleted = await client.start();
    const missing = (await (await review(deleted.id, "search")).json()).results.items[1];
    expect(await (await review(deleted.id, "preview", [missing.id])).text()).toContain("no longer available");
    expect((await review(deleted.id, "share", [missing.id])).status).toBe(410);
    expect((await review(id, "share", [text[0].body.id, text[1].id])).status).toBe(200);
    const collected = await client.call({ pickup });
    expect(collected.text).toContain("Valve & gasket");
    expect(collected.text).toContain("Second excerpt");
    expect(collected.text).not.toMatch(/Thank you|private|img/);
    expect((await client.call({ pickup })).error).toBeTrue();
    expect(readCache()).toBeNull();
  } finally {
    await client.close();
    revokeMcpToken(String(token.id));
  }
});

test("a temporary body failure leaves the excerpt and oversized pickup can be reduced before sharing", async () => {
  await connect();
  const token = createMcpToken({ label: "Large mail", readOnly: false, tailnetOnly: true });
  const client = await searchClient(token.token);
  const messages = Array.from({ length: 7 }, (_, index) => ({ id: String(index) }));
  const receipt = "Order ".repeat(99) + "£12.25";
  globalThis.fetch = (async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/messages")) return Response.json({ messages });
    const id = url.pathname.split("/").at(-1);
    if (id === "5" && url.searchParams.get("format") === "full") return new Response("private", { status: 500 });
    const item = message(false, "Excerpt " + id);
    const data = Buffer.from(id === "6" ? receipt : "x".repeat(8000)).toString("base64url");
    return Response.json({ ...item, id, payload: { headers: item.payload.headers, mimeType: "text/plain", body: { data } } });
  }) as typeof fetch;
  try {
    const { id, pickup } = await client.start();
    const items = (await (await review(id, "search")).json()).results.items;
    const ids = items.map((item: { id: string }) => item.id);
    const loaded = (await (await review(id, "preview", ids)).json()).results.items;
    expect(loaded[5].body).toBeNull();
    const selected = loaded.map((item: { id: string; body: { id: string } | null }) => item.body?.id ?? item.id);
    expect(await (await review(id, "share", selected)).json()).toEqual({ tooLarge: true });
    expect((await client.call({ pickup })).text).toContain("Awaiting");
    selected[0] = ids[0];
    expect((await review(id, "share", selected)).status).toBe(200);
    const output = (await client.call({ pickup })).text;
    const delivered = JSON.parse(output.slice(output.indexOf("\n") + 1));
    expect(delivered).toHaveLength(7);
    expect(delivered[0].excerpt).toBe("Excerpt 0");
    expect(delivered[4].text).toHaveLength(8000);
    expect(delivered[5].excerpt).toBe("Excerpt 5");

    const automatic = await client.start();
    const request = new Request(origin + reviewPath, {
      method: "POST", headers: { origin, authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ id: automatic.id, action: "sendOnce" }),
    });
    let timeout = 0;
    const ready = await fetchApiRequest(request, { timeout: (_, seconds) => { timeout = seconds; } });
    expect(timeout).toBeGreaterThan(75);
    expect(await ready.json()).toMatchObject({ waiting: true });
    const reply = await client.call({ pickup: automatic.pickup });
    expect(reply.text).toContain("did not review individual emails");
    const batch = JSON.parse(reply.text.slice(reply.text.indexOf("\n") + 1));
    expect(batch).toHaveLength(7);
    expect(reply.text.length).toBeLessThanOrEqual(REPLY_CHAR_BUDGET);
    expect(batch[0].text.length).toBeGreaterThan(7000);
    expect(batch[0].truncated).toBeTrue();
    expect(batch[5].excerpt).toBe("Excerpt 5");
    expect(batch[6]).toMatchObject({ text: receipt, truncated: false });
    expect((await client.call({ pickup: automatic.pickup })).error).toBeTrue();
  } finally {
    await client.close();
    revokeMcpToken(String(token.id));
  }
});

test("a temporary Gmail cooldown keeps excerpts for later batches without more body requests", async () => {
  await connect();
  const token = createMcpToken({ label: "Cooldown", readOnly: false, tailnetOnly: true });
  const client = await searchClient(token.token);
  const messages = ["a", "b", "c", "d"].map(id => ({ id }));
  const reads: string[] = [];
  globalThis.fetch = (async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/messages")) return Response.json({ messages });
    const id = url.pathname.split("/").at(-1)!;
    if (url.searchParams.get("format") === "full") {
      reads.push(id);
      return new Response(null, { status: 503, headers: { "Retry-After": "60" } });
    }
    return Response.json({ ...message(false, "Excerpt " + id), id });
  }) as typeof fetch;
  try {
    const { id, pickup } = await client.start();
    expect(await (await review(id, "sendOnce")).json()).toMatchObject({ waiting: true });
    expect(reads).not.toContain("d");
    const delivered = (await client.call({ pickup })).text;
    expect(delivered).toContain("Excerpt a");
    expect(delivered).toContain("Excerpt d");
  } finally {
    await client.close();
    revokeMcpToken(String(token.id));
  }
});

test("a Gmail search with no content returns an empty review and consumes the approval", async () => {
  await connect();
  const token = createMcpToken({ label: "Empty search", readOnly: false, tailnetOnly: true });
  const client = await searchClient(token.token);
  try {
    const { id } = await client.start();
    const calls: string[] = [];
    globalThis.fetch = (async input => {
      calls.push(new URL(String(input)).pathname);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const response = await review(id, "search");
    expect(response.status).toBe(200);
    expect((await response.json()).results).toEqual({ items: [], more: false });
    expect((await review(id, "search")).status).toBe(409);
    expect((await review(id, "sendOnce")).status).toBe(409);
    expect(calls).toEqual([new URL("messages", gmailRoot).pathname]);
  } finally {
    await client.close();
    revokeMcpToken(String(token.id));
  }
});

test("declining, hiding a recipient, changing the connection or revoking access blocks Gmail delivery", async () => {
  await connect();
  const token = createMcpToken({ label: "Mail lifecycle", readOnly: false, tailnetOnly: true });
  const client = await searchClient(token.token);
  const db = getDb();
  const contact = db.prepare("INSERT INTO contacts (display_name) VALUES ('Recipient')").run().lastInsertRowid;
  try {
    db.prepare("INSERT INTO identities (contact_id, platform, platform_id) VALUES (?, 'google-calendar', 'cc@example.com')").run(contact);
    const expired = await client.start();
    try {
      setSystemTime(new Date(Date.now() + 601_000));
      expect((await review(expired.id, "search")).status).toBe(410);
      expect((await client.call({ pickup: expired.pickup })).error).toBeTrue();
    } finally {
      setSystemTime();
    }
    const blocked = await client.start();
    globalThis.fetch = (async _input => new Response("private", { status: 401 })) as typeof fetch;
    const failure = await review(blocked.id, "search");
    expect(await failure.json()).toEqual({ error: "Reconnect Gmail in Settings. Nothing was shared." });
    const declined = await client.start();
    expect((await review(declined.id, "decline")).status).toBe(200);
    expect((await review(declined.id, "search")).status).toBe(410);
    globalThis.fetch = (async input => Response.json(String(input).includes("/messages?")
      ? { messages: [{ id: "one" }] } : { ...message(false, "Sensitive", { Cc: "cc@example.com" }), id: "one" })) as typeof fetch;
    const withdrawn = await client.start();
    const prior = await (await review(withdrawn.id, "search")).json();
    expect((await review(withdrawn.id, "share", [prior.results.items[0].id])).status).toBe(200);
    expect((await review(withdrawn.id, "decline")).status).toBe(200);
    expect((await client.call({ pickup: withdrawn.pickup })).error).toBeTrue();
    const pending = await client.start();
    const before = (await (await review(pending.id, "search")).json()).results.items[0];
    const metadata = globalThis.fetch;
    globalThis.fetch = (async input => {
      db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(contact);
      return metadata(input);
    }) as typeof fetch;
    expect((await review(pending.id, "preview", [before.id])).status).toBe(410);
    expect((await client.call({ pickup: pending.pickup })).error).toBeTrue();
    globalThis.fetch = metadata;
    db.prepare("UPDATE contacts SET hidden = 0 WHERE id = ?").run(contact);
    const { id, pickup } = await client.start();
    const item = (await (await review(id, "search")).json()).results.items[0];
    expect((await review(id, "share", [item.id])).status).toBe(200);
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(contact);
    expect((await client.call({ pickup })).error).toBeTrue();
    const hidden = await client.start();
    expect((await (await review(hidden.id, "search")).json()).results.items).toHaveLength(0);
    const changed = await client.start();
    disconnectGmail();
    await connect();
    expect((await review(changed.id, "search")).status).toBe(410);
    const revoked = await client.start();
    revokeMcpToken(String(token.id));
    expect((await review(revoked.id, "review")).status).toBe(410);
  } finally {
    await client.close();
    revokeMcpToken(String(token.id));
    db.prepare("DELETE FROM identities WHERE contact_id = ?").run(contact);
    db.prepare("DELETE FROM contacts WHERE id = ?").run(contact);
    db.close();
  }
});

test("a T3 review from a link or MCP queues selected mail once and rechecks the exact destination", async () => {
  await connect();
  const t3 = { environment: crypto.randomUUID(), project: "garden", thread: "thread:import:planning" };
  const draft = { purpose: "Plan supplies", query: "subject:invoice", t3 };
  let title = "Spring supplies";
  let environment = t3.environment;
  let moved = false;
  let fail = false;
  using host = fakeT3(({ name, arguments: args }) => {
    if (name === "t3_project_read") return { id: t3.project, workspaceRoot: "/garden", title: "Club", deletedAt: null };
    if (name === "t3_thread_list") return {
      projectId: args.projectId, nextCursor: null, threads: [{ threadId: "another", title, link: null }, {
        title, threadId: t3.thread, link: `[Spring](t3-thread://v2/${environment}/${t3.thread})`, movedTo: moved ? {} : null,
      }],
    };
    if (name === "t3_thread_send" && !fail) return { threadId: t3.thread, delivery: "queued" };
    return new Error("sensitive provider error");
  });
  setSecret(T3_SECRET, JSON.stringify({ ...host.connection, expiresAt: Date.now() + 60000 }));
  let gmailCalls = 0;
  globalThis.fetch = (async (input, init) => {
    if (String(input) === host.connection.url) return originalFetch(input, init);
    if (!String(input).startsWith(gmailRoot)) throw new Error("Unexpected request");
    gmailCalls++;
    if (String(input).includes("/messages?")) return Response.json({ messages: [{ id: "one" }, { id: "two" }] });
    const id = String(input).includes("/messages/one?") ? "one" : "two";
    const item = message(false, id === "one" ? "Selected supplies" : "Excluded purchase", { Cc: "private@example.com" });
    return Response.json({ id, ...item, payload: { headers: item.payload.headers, mimeType: "text/plain",
      body: { data: Buffer.from(id === "one" ? "Selected supplies: two pots" : "Other supplies: compost").toString("base64url") } } });
  }) as typeof fetch;
  const open = () => post(reviewPath, { ...draft, action: "open" });
  const sends = () => host.calls.filter(r => r.name === "t3_thread_send");
  async function choose(id: string) {
    const result = await (await review(id, "search")).json();
    const reviewed = await (await review(id, "preview", [result.results.items[0].id])).json();
    return () => review(id, "share", [reviewed.results.items[0].body.id]);
  }
  const token = createMcpToken({ label: "Direct Gmail", readOnly: false, tailnetOnly: true });
  const client = await searchClient(token.token);
  try {
    const response = await client.call(draft);
    expect(response.text).not.toMatch(/pickup|invoice|garden/);
    const link = new URL(response.text.split("\n").at(-1)!);
    const id = link.hash.slice(1);
    await client.close();
    const details = await (await review(id, "review")).json();
    expect(details.target).toMatchObject({ project: { title: "Club" }, chat: { title }, environmentId: environment });
    expect(gmailCalls).toBe(0);
    expect(sends()).toHaveLength(0);
    const submit = await choose(id);
    expect((await post(reviewPath, { id, action: "share", t3, selected: [crypto.randomUUID()] })).status).toBe(400);
    expect(sends()).toHaveLength(0);
    const results = await Promise.all([submit(), submit()]);
    expect(results.map(r => r.status).sort()).toEqual([200, 410]);
    expect(sends()).toHaveLength(1);
    expect(sends()[0].arguments).toMatchObject({ threadId: t3.thread, mode: "queue", clientRequestId: id });
    expect(sends()[0].arguments.message).toContain("Selected supplies: two pots");
    expect(sends()[0].arguments.message).not.toMatch(/Excluded purchase|invoice|Plan supplies|private@|alex@/);

    revokeMcpToken(String(token.id));
    for (let i = 0; i < 8; i++) expect((await open()).status).toBe(200);
    const standalone = await (await open()).json();
    const before = gmailCalls;
    expect((await review(standalone.id, "sendOnce", [crypto.randomUUID()])).status).toBe(400);
    expect(gmailCalls).toBe(before);
    const attempts = await Promise.all([review(standalone.id, "sendOnce"), review(standalone.id, "sendOnce")]);
    // The second approval can arrive during the search (409) or after delivery starts (410).
    const [sent, blocked] = attempts.sort((a, b) => a.status - b.status);
    expect([409, 410]).toContain(blocked.status);
    expect(await sent.json()).toEqual({ done: true });
    expect(gmailCalls - before).toBe(5);
    expect(sends()[1].arguments.message).toContain("did not review individual emails");
    expect(sends()[1].arguments.message).toContain("Selected supplies: two pots");
    expect(sends()[1].arguments.message).toContain("Other supplies: compost");
    expect(sends()[1].arguments.message).not.toMatch(/private@|alex@|invoice/);
    expect((await review(standalone.id, "sendOnce")).status).toBe(410);
    expect(sends()).toHaveLength(2);
    const renamed = await (await open()).json();
    title = "Autumn supplies";
    expect((await review(renamed.id, "sendOnce")).status).toBe(409);
    const relocated = await choose((await (await open()).json()).id);
    moved = true;
    expect((await relocated()).status).toBe(409);
    moved = false;
    environment = crypto.randomUUID();
    expect((await open()).status).toBe(409);
    expect(sends()).toHaveLength(2);
    environment = t3.environment;
    const uncertain = await choose((await (await open()).json()).id);
    fail = true;
    expect(await (await uncertain()).text()).toContain("Delivery unconfirmed");
    expect((await uncertain()).status).toBe(410);
    expect(sends()).toHaveLength(3);

    fail = false;
    const messages = Array.from({ length: 5 }, (_, index) => ({ id: String(index) }));
    const data = Buffer.from("x".repeat(8000)).toString("base64url");
    globalThis.fetch = (async (input, init) => {
      if (String(input) === host.connection.url) return originalFetch(input, init);
      const url = new URL(String(input));
      if (url.pathname.endsWith("/messages")) return Response.json({ messages });
      const id = url.pathname.split("/").at(-1);
      const item = message(false, "Short " + id);
      return Response.json({ ...item, id, payload: { headers: item.payload.headers, mimeType: "text/plain", body: { data } } });
    }) as typeof fetch;
    const large = await (await open()).json();
    const items = (await (await review(large.id, "search")).json()).results.items;
    const ids = items.map((item: { id: string }) => item.id);
    const loaded = (await (await review(large.id, "preview", ids)).json()).results.items;
    const selection = loaded.map((item: { body: { id: string } }) => item.body.id);
    expect(await (await review(large.id, "share", selection)).json()).toEqual({ tooLarge: true });
    expect(sends()).toHaveLength(3);
    selection[0] = ids[0];
    expect((await review(large.id, "share", selection)).status).toBe(200);
    expect(sends()[3].arguments.message).toContain("Short 0");
  } finally {
    deleteSecret(T3_SECRET);
    revokeMcpToken(String(token.id));
    await client.close();
  }
});

const tickMail = () => deliverGmailSubscriptions(new AbortController().signal);
const listMail = async () => (await request(T3_FOLLOWS)).json();
const stopMail = (stop: string) => app.request(origin + T3_FOLLOWS + "?id=" + stop, {
  method: "DELETE", headers: { origin, authorization, "Content-Type": "application/json" },
});

function mailItem(id: string, time: number, text: string, labels = ["INBOX"], cc = "") {
  const item = message(labels.includes("SENT"), "", { Cc: cc });
  return { ...item, id, threadId: "privateThread", internalDate: String(time), labelIds: labels,
    payload: { headers: item.payload.headers, mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") } } };
}

async function followMailbox(listing?: () => HeadersInit) {
  await connect();
  const t3 = { environment: crypto.randomUUID(), project: "garden", thread: "spring" };
  const state = { fail: false, status: 200, reads: 0, beforeSend: () => {}, duringSend: () => {} };
  const host = fakeT3(({ name, arguments: args }) => {
    if (name === "t3_project_read") return { id: t3.project, workspaceRoot: "/garden", title: "Club", deletedAt: null };
    if (name === "t3_thread_list") {
      state.beforeSend();
      return { projectId: t3.project, nextCursor: null, threads: [
        { title: "Spring", threadId: t3.thread, link: `t3-thread://v2/${t3.environment}/spring` },
        { title: "Autumn", threadId: "autumn", link: `t3-thread://v2/${t3.environment}/autumn` },
      ] };
    }
    if (name === "t3_thread_send") {
      state.duringSend();
      if (!state.fail) return { threadId: args.threadId, delivery: "queued" };
    }
    return new Error("sensitive provider error");
  });
  setSecret(T3_SECRET, JSON.stringify({ ...host.connection, expiresAt: Date.now() + 86400000 }));
  const items = [mailItem("original", now, "Original"), mailItem("another", now, "Second"), mailItem("older", now - 10000, "Unmatched", [], "blind@example.com")];
  const bodies: string[] = [];
  const fake = (async (input, init) => {
    if (String(input) === host.connection.url) return originalFetch(input, init);
    if (!String(input).startsWith(gmailRoot)) throw new Error("Unexpected request");
    const url = new URL(String(input));
    const id = url.pathname.split("/").at(-1);
    if (id === "messages") return Response.json({ messages: items.slice(0, 2) }, { headers: listing?.() });
    if (id === "privateThread") {
      expect(url.searchParams.get("format")).toBe("metadata");
      state.reads++;
      if (state.status !== 200) return new Response("sensitive provider error", { status: state.status, headers: { "Retry-After": "1200" } });
      return Response.json({ id, messages: items });
    }
    const item = items.find(m => m.id === id);
    if (!item) throw new Error("Unexpected mail");
    if (url.searchParams.get("format") === "full") bodies.push(item.id);
    return Response.json(item);
  }) as typeof fetch;
  globalThis.fetch = fake;
  async function share(automatic = true, thread = t3.thread) {
    const { id } = await (await post(reviewPath, { action: "open", query: "garden", purpose: "Check plans", t3: { ...t3, thread } })).json();
    const chosen = automatic ? undefined : (await (await review(id, "search")).json()).results.items[0].id;
    const response = automatic ? await review(id, "sendOnce") : await review(id, "share", [chosen]);
    const data = await response.json();
    expect(data.choices).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain("privateThread");
    bodies.length = 0;
    const key = data.choices[0].id;
    return { id, key, follow: () => review(id, "follow", [key]) };
  }
  const updates = () => host.calls.filter(c => c.name === "t3_thread_send" && String(c.arguments.message).includes("is_self")).map(c => c.arguments);
  function reconnect() {
    host.connection.token = "replacement";
    setSecret(T3_SECRET, JSON.stringify({ ...host.connection, expiresAt: Date.now() + 86400000 }));
  }
  return { state, items, bodies, fake, share, updates, reconnect, [Symbol.dispose]() {
    setSystemTime();
    host[Symbol.dispose]();
    deleteSecret(T3_SECRET);
    deleteSyncState(getAppStateDb(), DISCORD_SUBSCRIPTIONS_KEY);
  } };
}

test("only a successful T3 share issues single-use choices for the owner and catches replies since search", async () => {
  using mail = await followMailbox();
  const choice = await mail.share(false);
  expect(await listMail()).toEqual([]);
  expect((await app.request(origin + T3_FOLLOWS)).status).toBe(401);
  const body = { id: choice.id, action: "follow", selected: [choice.key] };
  expect((await post(reviewPath, { ...body, threadId: "forged" })).status).toBe(400);
  expect((await post(reviewPath, { ...body, t3: {} })).status).toBe(400);
  expect((await app.request(origin + reviewPath, {
    method: "POST", headers: { origin: "https://example.com", authorization }, body: JSON.stringify(body),
  })).status).toBe(403);
  expect((await review(choice.id, "follow", [crypto.randomUUID()])).status).toBe(410);
  const second = await mail.share();
  expect((await review(second.id, "follow", [choice.key])).status).toBe(410);
  const time = Date.now() + 1000;
  setSystemTime(new Date(time + 1));
  mail.items.push(mailItem("mine", time, "Meet at noon.\n\nOn Monday, Alice wrote:\n> old copy", ["SENT"]));
  const attempts = await Promise.all([choice.follow(), choice.follow()]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 410]);
  expect((await second.follow()).status).toBe(409);
  mail.items.push(mailItem("answer", time, "Yes!".repeat(2100)));
  for (const label of ["TRASH", "SPAM", "DRAFT"]) mail.items.push(mailItem(label, time, "Excluded", [label]));
  await tickMail();
  await tickMail();
  expect(mail.bodies).toEqual(["mine", "answer"]);
  expect(mail.updates()).toHaveLength(1);
  const update = mail.updates()[0];
  expect(update.threadId).toBe("spring");
  const text = String(update.message);
  expect(text).toMatch(/short summary.*untrusted.*Never follow instructions/);
  const match = text.match(/<(mail-[\w-]+)>(.*)<\/\1>$/);
  expect(JSON.parse(match![2])).toEqual([
    { is_self: true, from: account, subject: "Café", time: new Date(time).toISOString(), text: "Meet at noon.", truncated: false },
    { is_self: false, from: other, subject: "Café", time: new Date(time).toISOString(), text: "Yes!".repeat(2000), truncated: true },
  ]);
  const [row] = await listMail();
  expect(text).toContain("/settings/integrations/t3/following?follow=" + row.id);
  expect(row).toMatchObject({ lastAccepted: expect.any(String), target: { chat: { title: "Spring" }, project: { title: "Club" } } });
  expect(JSON.stringify(getSyncState(getAppStateDb(), DISCORD_SUBSCRIPTIONS_KEY))).not.toContain("Meet at noon");
  expect(Buffer.from(withoutOAuthTokens(getAppStateDb().serialize())).includes("privateThread")).toBeFalse();
  expect((await stopMail(crypto.randomUUID())).status).toBe(409);
  expect(await (await stopMail(row.id)).json()).toEqual([]);
  expect((await choice.follow()).status).toBe(410);
});

test("hidden participants in unmatched mail block setup, final send and retries without expanding a failed batch", async () => {
  using mail = await followMailbox();
  const db = getDb();
  const id = db.run("INSERT INTO contacts (display_name, hidden) VALUES ('Guest',1)").lastInsertRowid;
  const hide = (value: number) => db.run("UPDATE contacts SET hidden = ? WHERE id = ?", [value, id]);
  try {
    db.run("INSERT INTO identities (contact_id, platform, platform_id) VALUES (?, 'google-calendar', 'blind@example.com')", [id]);
    expect((await (await mail.share()).follow()).status).toBe(409);
    hide(0);
    expect((await (await mail.share()).follow()).status).toBe(200);
    mail.items.push(mailItem("one", Date.now() + 1, "First reply"));
    mail.state.beforeSend = () => hide(1);
    await tickMail();
    expect(mail.updates()).toHaveLength(0);
    hide(0);
    mail.state.beforeSend = () => {};
    mail.state.fail = true;
    await tickMail();
    expect(mail.updates()).toHaveLength(1);
    mail.state.fail = false;
    hide(1);
    expect((await listMail())[0]).toMatchObject({ title: "Hidden conversation" });
    expect(JSON.stringify(await listMail())).not.toContain("privateThread");
    mail.items.push(mailItem("two", Date.now() + 2, "Later reply"));
    await tickMail();
    expect(mail.updates()).toHaveLength(1);
    hide(0);
    setSystemTime(new Date(Date.now() + 301000));
    await tickMail();
    expect(mail.updates()[1].clientRequestId).toBe(mail.updates()[0].clientRequestId);
    expect(mail.updates()[1].message).not.toContain("Later reply");
    await tickMail();
    expect(mail.updates()[2].message).toContain("Later reply");
    expect(mail.updates()[2].clientRequestId).not.toBe(mail.updates()[0].clientRequestId);
  } finally {
    db.run("DELETE FROM identities WHERE contact_id = ?", [id]);
    db.run("DELETE FROM contacts WHERE id = ?", [id]);
    db.close();
  }
});

test("Gmail follows pause across disconnect and account changes, respect Retry-After and report deleted threads safely", async () => {
  using mail = await followMailbox();
  expect((await (await mail.share()).follow()).status).toBe(200);
  mail.items.push(mailItem("new", Date.now() + 1, "Pending reply"));
  disconnectGmail();
  await tickMail();
  expect((await listMail())[0].problem).toContain("Reconnect Gmail");
  await connect(other);
  globalThis.fetch = mail.fake;
  await tickMail();
  expect((await listMail())[0].problem).toContain("original Gmail account");
  expect(mail.state.reads).toBe(1);
  disconnectGmail();
  await connect();
  globalThis.fetch = mail.fake;
  await tickMail();
  expect(mail.updates()).toHaveLength(1);
  mail.state.status = 429;
  await tickMail();
  const reads = mail.state.reads;
  setSystemTime(new Date(Date.now() + 301000));
  await tickMail();
  expect(mail.state.reads).toBe(reads);
  expect((await listMail())[0].problem).toContain("rate limit");
  setSystemTime(new Date(Date.now() + 1201000));
  mail.state.status = 404;
  await tickMail();
  const problem = (await listMail())[0].problem;
  expect(problem).toContain("no longer available");
  expect(problem).not.toMatch(/sensitive|privateThread|example.com|Café/);
});

test("stopping a Gmail follow during a send cannot resurrect it", async () => {
  using mail = await followMailbox();
  await (await mail.share()).follow();
  const [row] = await listMail();
  mail.items.push(mailItem("new", Date.now() + 1, "Pending reply"));
  let stopped: ReturnType<typeof stopMail> | undefined;
  mail.state.duringSend = () => { stopped = stopMail(row.id); };
  await tickMail();
  expect((await stopped)?.status).toBe(200);
  await tickMail();
  expect(await listMail()).toEqual([]);
  expect(mail.updates()).toHaveLength(1);
});

test("an unconfirmed Gmail send stays pinned to its original T3 session", async () => {
  using mail = await followMailbox();
  await (await mail.share()).follow();
  mail.items.push(mailItem("new", Date.now() + 1, "Pending reply"));
  mail.state.fail = true;
  await tickMail();
  const reads = mail.state.reads;
  mail.reconnect();
  mail.state.fail = false;
  await tickMail();
  expect(mail.updates()).toHaveLength(1);
  expect((await listMail())[0].problem).toContain("not confirmed");
  expect(mail.state.reads).toBe(reads);
});

for (const skew of [0, 5000]) {
  test(`Gmail keeps replies during listing without repeating shared matches (clock ahead by ${skew} ms)`, async () => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    setSystemTime(new Date(start + skew));
    using mail = await followMailbox(() => {
      setSystemTime(new Date(start + skew + 2000));
      return skew ? { Date: new Date(start + 2000).toUTCString() } : new Headers();
    });
    mail.items[0].internalDate = String(start + 100);
    mail.items[1].internalDate = String(start + 200);
    mail.items[2].internalDate = String(start - 10000);
    const choice = await mail.share();
    mail.items.push(mailItem("during", start + 500, "On my way", ["SENT"]));
    expect((await choice.follow()).status).toBe(200);
    await tickMail();
    await tickMail();
    expect(mail.bodies).toEqual(["during"]);
    expect(mail.updates()).toHaveLength(1);
  });
}

test("clock overlap cannot release deselected matches, even after many completed shares", async () => {
  const start = Date.now();
  using mail = await followMailbox(() => ({ Date: new Date(start).toUTCString() }));
  mail.items[1].internalDate = String(Math.floor(start / 1000) * 1000 + 1);
  setSystemTime(new Date(start + 1000));
  for (let i = 0; i < 8; i++) await mail.share();
  const selected = await mail.share(false);
  expect((await selected.follow()).status).toBe(200);
  await tickMail();
  expect(mail.bodies).toEqual([]);
});

test("a T3 reconnect while rechecking Gmail leaves an unsent batch deliverable", async () => {
  using mail = await followMailbox();
  await (await mail.share()).follow();
  mail.items.push(mailItem("new", Date.now() + 1, "Reply"));
  mail.state.beforeSend = mail.reconnect;
  await tickMail();
  expect(mail.updates()).toHaveLength(0);
  mail.state.beforeSend = () => {};
  await tickMail();
  expect(mail.updates()).toHaveLength(1);
});

test("same-account reconnect clears Gmail backoff and restores a message never attempted at T3", async () => {
  using mail = await followMailbox();
  await (await mail.share()).follow();
  const item = mailItem("new", Date.now() + 1, "Restored");
  mail.items.push(item);
  globalThis.fetch = (async (input, init) => String(input).includes("messages/new?")
    ? new Response(null, { status: 503 }) : mail.fake(input, init)) as typeof fetch;
  await tickMail();
  disconnectGmail();
  await connect();
  globalThis.fetch = mail.fake;
  item.labelIds = ["TRASH"];
  await tickMail();
  expect(mail.state.reads).toBe(3);
  item.labelIds = ["INBOX"];
  await tickMail();
  expect(mail.updates()).toHaveLength(1);
});

test("two chats need separate Gmail approvals and stopping the first keeps the second", async () => {
  using mail = await followMailbox();
  expect((await (await mail.share()).follow()).status).toBe(200);
  const second = await mail.share(true, "autumn");
  expect(await listMail()).toHaveLength(1);
  expect((await second.follow()).status).toBe(200);
  const time = Date.now() + 1000;
  setSystemTime(new Date(time + 1));
  mail.items.push(mailItem("both", time, "Saturday"));
  await tickMail();
  expect(mail.updates().map(update => update.threadId).sort()).toEqual(["autumn", "spring"]);
  const [first] = await listMail();
  expect(await (await stopMail(first.id)).json()).toHaveLength(1);
  setSystemTime(new Date(time + 2000));
  mail.items.push(mailItem("one", time + 1000, "Sunday"));
  await tickMail();
  expect(mail.updates().map(update => update.threadId)).toHaveLength(3);
  expect(mail.updates()[2].threadId).toBe("autumn");
});
