import { deleteSecret, setSecret } from "../config/secrets";
import { fakeT3 } from "../testing/t3";
import { T3_SECRET } from "../workspaces/t3-client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpToken, revokeMcpToken } from "./mcp-tokens";
import { GMAIL_SEARCH_TOOL } from "../platforms/google/gmail/shared/search";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { withoutOAuthTokens } from "../backup/without-oauth-tokens";
import { getAppStateDb, setSyncState } from "../db/app-state";
import { getDb } from "../db/schema";
import { disconnectGmail, gmailGrant, gmailRoot } from "../platforms/google/gmail/auth";
import { readCache } from "../platforms/google/gmail/preview";
import { GMAIL_CONNECT, OAUTH_WEB_CALLBACK } from "../shared/oauth";
import { getSyncSourceRow } from "../sync/config";
import { runSourceOnce } from "../sync/once";
import { app } from "./index";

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
    return Response.json({
      ...message(false, id === "receipt" ? "Brake pads" : "Other purchase", {
        From: "noreply@example.com", Bcc: "private@example.com", "Auto-Submitted": "auto-generated",
      }), labelIds: id === "trash" ? ["TRASH"] : ["INBOX"], internalDate: "1640995200000", id,
    });
  }) as typeof fetch;
  try {
    expect((await first.call({ query: 1, purpose: "private" })).error).toBeTrue();
    expect((await first.call({ query: "from:store\n", purpose: "private" })).error).toBeTrue();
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
    const [search, duplicate] = await Promise.all([review(id, "search"), review(id, "search")]);
    expect(duplicate.status).toBe(409);
    expect(search.status).toBe(200);
    expect(calls).toHaveLength(4);
    expect(calls[0].searchParams.get("q")).toBe("subject:brakes");
    expect(calls[1].searchParams.get("fields")).not.toMatch(/body|parts/);
    const { results } = await search.json();
    expect(results.items).toHaveLength(2);
    expect(results.more).toBeTrue();
    expect(JSON.stringify(results)).not.toMatch(/private|excluded-body/);
    expect(await first.call({ pickup })).toEqual(pending);
    const chosen = results.items[0].id;
    expect((await review(id, "share", [chosen, chosen])).status).toBe(400);
    expect((await review(id, "share", [crypto.randomUUID()])).status).toBe(400);
    expect((await review(id, "share", [chosen])).status).toBe(200);
    expect(await (await review(id, "review")).json()).toMatchObject({ waiting: true });
    expect((await second.call({ pickup })).error).toBeTrue();
    expect((await first.call({ pickup: id })).error).toBeTrue();
    const result = await first.call({ pickup });
    expect(result.text).toContain("Brake pads");
    expect(result.text).not.toMatch(/Other purchase|private|excluded-body|receipt|to"|alex@/);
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
    return Response.json({ id, ...message(false, id === "one" ? "Selected supplies" : "Excluded purchase", { Cc: "private@example.com" }) });
  }) as typeof fetch;
  const open = () => post(reviewPath, { ...draft, action: "open" });
  const sends = () => host.calls.filter(r => r.name === "t3_thread_send");
  async function choose(id: string) {
    const result = await (await review(id, "search")).json();
    return () => review(id, "share", [result.results.items[0].id]);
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
    expect(sends()[0].arguments.message).toContain("Selected supplies");
    expect(sends()[0].arguments.message).not.toMatch(/Excluded purchase|invoice|Plan supplies|private@|alex@/);

    revokeMcpToken(String(token.id));
    for (let i = 0; i < 8; i++) expect((await open()).status).toBe(200);
    const standalone = await (await open()).json();
    const send = await choose(standalone.id);
    expect((await send()).status).toBe(200);
    expect(sends()).toHaveLength(2);
    const renamed = await choose((await (await open()).json()).id);
    title = "Autumn supplies";
    expect((await renamed()).status).toBe(409);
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
  } finally {
    deleteSecret(T3_SECRET);
    revokeMcpToken(String(token.id));
    await client.close();
  }
});
