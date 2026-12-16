import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { app } from "./index";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createTokenManager } from "../lib/oauth-tokens";
import { googleHealthSyncSource } from "../platforms/google/health/sync";
import { OAUTH_WEB_CALLBACK } from "../shared/oauth";

const originalFetch = globalThis.fetch;
const password = process.env.AUTH_PASSWORD;
const tokens = createTokenManager("google-health");
const origin = "https://localhost";
const callback = origin + OAUTH_WEB_CALLBACK;
const path = "/api/sync/sources/google-health/connect";
const authorization = "Basic " + btoa(":synthetic");
const web = { client_id: "test.apps.googleusercontent.com", client_secret: "test-secret", redirect_uris: [callback] };
const location = "https://www.googleapis.com/auth/googlehealth.location.readonly";
const start = (client?: unknown, headers = { origin, authorization }) => app.request("http://localhost" + path, {
  method: "POST", headers: { ...headers, "X-Forwarded-Proto": "https", "Content-Type": "application/json" }, body: JSON.stringify({ client }),
});
beforeEach(() => { process.env.AUTH_PASSWORD = "synthetic"; });
afterEach(() => {
  if (password === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = password;
  globalThis.fetch = originalFetch;
  tokens.clear();
});

async function begin(client?: unknown, response?: Response) {
  response ??= await start(client);
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().find(value => value.startsWith("timeline_oauth="));
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/Secure/i);
  const { url } = await response.json();
  expect(url).not.toContain(web.client_secret);
  const consent = new URL(url);
  expect(consent.origin).toBe("https://accounts.google.com");
  const params = consent.searchParams;
  expect(params.get("redirect_uri")).toBe(callback);
  expect(params.get("code_challenge_method")).toBe("S256");
  const scope = params.get("scope")!;
  expect(scope.split(" ")).toContain(location);
  const session = response.headers.getSetCookie().find(value => value.startsWith("timeline_session="));
  const headers = { cookie: cookie!.split(";")[0] + "; " + session!.split(";")[0], "Sec-Fetch-Site": "cross-site" };
  const finish = (query = "code=test", overrides = {}, method = "GET", site = callback) => app.request(
    site + "?state=" + params.get("state") + "&" + query, { method, headers: { ...headers, ...overrides } });
  const calls: string[] = [];
  function mock(grant: string, id = "account-a") {
    globalThis.fetch = (async (input, init) => {
      calls.push(String(input));
      if (String(input) === "https://oauth2.googleapis.com/token") {
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("client_secret")).toBe(web.client_secret);
        expect(body.get("redirect_uri")).toBe(callback);
        expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(params.get("code_challenge")!);
        return Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600, scope: grant });
      }
      if (String(input).endsWith("/users/me/identity")) return Response.json({ healthUserId: id });
      if (String(input).endsWith("/users/me/profile")) return Response.json({ displayName: "Alice" });
      throw new Error("Unexpected request");
    }) as typeof fetch;
  }
  return { finish, mock, scope, calls };
}

test("sign-in requires an owner, the same origin and a Google web client", async () => {
  expect((await start({ web }, { origin, authorization: "" })).status).toBe(401);
  expect((await start({ web }, { origin: "https://elsewhere.example.com", authorization })).status).toBe(403);
  const invalid = await start({ web: { ...web, client_id: ".apps.googleusercontent.com" } });
  expect(invalid.status).toBe(400);
  expect(await invalid.text()).not.toContain(web.client_secret);
  expect(tokens.load()).toBeNull();
  delete process.env.AUTH_PASSWORD;
  expect((await start({ web })).status).toBe(403);
});

test("browser-bound single use sign-in, optional location, reauthorization and redacted status", async () => {
  const first = await begin({ web });
  first.mock(first.scope.replace(location, "").trim());
  expect((await first.finish("code=test", { cookie: "", authorization })).headers.get("Location")).toContain("expired");
  expect((await first.finish("code=test", {}, "HEAD")).headers.get("Location")).toContain("expired");
  expect((await first.finish("code=test", {}, "GET", callback.replace("https:", "http:"))).headers.get("Location")).toContain("expired");
  const expired = await first.finish("code=test", { cookie: "" });
  expect(expired.headers.get("Location")).toContain("expired");
  expect(expired.headers.get("Cache-Control")).toBe("no-store");
  expect(expired.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(first.calls).toHaveLength(0);
  const result = await first.finish();
  expect(result.status).toBe(303);
  expect(result.headers.get("Location")).toBe("/sync/google-health?tab=settings&connection=connected");
  expect(result.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect((await first.finish()).headers.get("Location")).toContain("expired");
  expect(first.calls).toHaveLength(3);
  expect(await googleHealthSyncSource.canSync()).toBeNull();
  expect(googleHealthSyncSource.connection?.()).toEqual({ webConnected: true, newPermissions: false, workoutRoutes: false });
  const second = await begin();
  second.mock(second.scope);
  expect((await second.finish()).headers.get("Location")).toContain("=connected");
  const listing = await app.request(origin + "/api/sync/sources", { headers: { authorization } });
  const payload = await listing.text();
  expect(payload).not.toMatch(/test-(access|refresh|secret)|account-a|client_secret/);
  expect(JSON.parse(payload).sources).toContainEqual(expect.objectContaining({
    name: "google-health", authStatus: "connected", connection: { webConnected: true, newPermissions: false, workoutRoutes: true },
  }));
});

test("failed and cancelled sign-ins, wrong accounts and concurrent changes keep the working grant", async () => {
  const first = await begin({ web });
  first.mock(first.scope);
  expect((await first.finish()).headers.get("Location")).toContain("=connected");
  const saved = tokens.load()!;
  const cancelled = await begin();
  expect((await cancelled.finish("error=access_denied")).headers.get("Location")).toContain("cancelled");
  expect(cancelled.calls).toEqual([]);
  const partial = await begin();
  partial.mock(location);
  expect((await partial.finish()).headers.get("Location")).toContain("incomplete");
  const different = await begin();
  different.mock(different.scope, "account-b");
  expect((await different.finish()).headers.get("Location")).toContain("account");
  expect(tokens.load()).toEqual(saved);
  const raced = await begin();
  raced.mock(raced.scope.replace(location, "").trim());
  tokens.save({ ...saved, access_token: "test-updated" });
  expect((await raced.finish()).headers.get("Location")).toContain("connected");
  expect(googleHealthSyncSource.connection?.().workoutRoutes).toBe(false);
  const stale = await begin();
  stale.mock(stale.scope);
  tokens.save({ ...saved, access_token: "newer", refresh_token: "newer-grant" });
  expect((await stale.finish()).headers.get("Location")).toContain("failed");
  expect(tokens.load()?.access_token).toBe("newer");
});

test("legacy grants refresh for identity only, retain their label and require confirmation if revoked", async () => {
  const directory = join(homedir(), ".config/timeline");
  mkdirSync(directory, { recursive: true });
  const config = join(directory, "google-health.json");
  writeFileSync(config, JSON.stringify({ client_id: web.client_id, client_secret: web.client_secret }));
  try {
    const legacy = { access_token: "old", refresh_token: "legacy", account_name: "original", expires_at: 0 };
    tokens.save(legacy);
    globalThis.fetch = (async input => String(input).endsWith("/token")
      ? Response.json({ access_token: "refreshed", expires_in: 3600 })
      : Response.json({ healthUserId: "account-a" })) as typeof fetch;
    const same = await begin();
    expect(tokens.load()).toEqual(legacy);
    same.mock(same.scope);
    expect((await same.finish()).headers.get("Location")).toContain("connected");
    expect(tokens.load()).toMatchObject({ account_name: "original", identity: "account-a" });

    const revoked = { ...legacy, expires_at: Date.now() + 3600000 };
    tokens.save(revoked);
    globalThis.fetch = (async () => new Response("", { status: 401 })) as unknown as typeof fetch;
    expect((await start({ web })).status).toBe(409);
    expect(tokens.load()).toEqual(revoked);
    const approved = await app.request(origin + path, {
      method: "POST", headers: { origin, authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ client: { web }, sameAccount: true }),
    });
    const recovery = await begin(undefined, approved);
    recovery.mock(recovery.scope);
    expect((await recovery.finish()).headers.get("Location")).toContain("connected");
    expect(tokens.load()).toMatchObject({ account_name: "original", identity: "account-a" });
  } finally {
    rmSync(config, { force: true });
  }
});
