import { afterEach, beforeEach, expect, test } from "bun:test";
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
