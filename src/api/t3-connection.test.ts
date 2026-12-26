import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { deleteSecret } from "../config/secrets";
import { ROUTES } from "../shared/page-routes";
import { T3_API, T3_CALLBACK } from "../shared/t3-integration";
import { authMiddleware } from "./auth";
import { getT3Connection, t3ConnectionStatus } from "../workspaces/t3-client";
import { createT3ConnectionRoutes } from "./t3-connection";

const oldFetch = globalThis.fetch;
const password = process.env.AUTH_PASSWORD;
const site = "https://localhost";
const issuer = "http://127.0.0.1:3773";
const resource = issuer + "/mcp";
const authorization = "Basic " + btoa(":synthetic");
const headers = { authorization, origin: site, "Content-Type": "application/json" };
const fullAccess = "orchestration:read orchestration:operate settings:write source-control:write";
const token = { access_token: "synthetic-token", token_type: "Bearer", scope: fullAccess, expires_in: 30 * 86400 };

let changes = 0;
const app = new Hono().use("/api/*", authMiddleware).route("/", createT3ConnectionRoutes(() => { changes++; }));
const post = (path: string, body: unknown, overrides = {}) => app.request(site + T3_API + path, {
  method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body),
});

beforeEach(() => {
  process.env.AUTH_PASSWORD = "synthetic";
  changes = 0;
});
afterEach(() => {
  globalThis.fetch = oldFetch;
  if (password === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = password;
  deleteSecret("t3-oauth");
});

async function begin(exchange = async () => Response.json(token), revoke = async () => new Response("")) {
  const revoked: string[] = [];
  let exchanged = 0;
  globalThis.fetch = (async (url, options) => {
    expect(options?.redirect).toBe("error");
    expect(options?.method).toBe("POST");
    switch (String(url)) {
      case issuer + "/oauth/mcp/register":
        expect(JSON.parse(String(options?.body))).toEqual({
          client_name: "Timeline", redirect_uris: [site + T3_CALLBACK], token_endpoint_auth_method: "none",
        });
        return Response.json({ client_id: "sample-client" }, { status: 201 });
      case issuer + "/oauth/mcp/token": {
        const form = new URLSearchParams(String(options?.body));
        expect(form.get("resource")).toBe(resource);
        expect(form.get("redirect_uri")).toBe(site + T3_CALLBACK);
        expect(form.get("client_id")).toBe("sample-client");
        expect(form.get("code")).toBe("sample-code");
        expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(params.get("code_challenge")!);
        exchanged++;
        return exchange();
      }
      case issuer + "/oauth/mcp/revoke":
        revoked.push(new URLSearchParams(String(options?.body)).get("token")!);
        return revoke();
      default: throw new Error("Unexpected T3 request");
    }
  }) as typeof fetch;
  const response = await post("/connect", { url: resource + "/" });
  expect(response.status).toBe(200);
  const cookies = response.headers.getSetCookie();
  expect(cookies.find(value => value.startsWith("timeline_t3_oauth="))).toMatch(/HttpOnly.*Secure.*SameSite=Lax/);
  const cookie = cookies.map(value => value.split(";")[0]).join("; ");
  const consent = new URL((await response.json()).url);
  expect(consent.origin + consent.pathname).toBe(issuer + "/oauth/mcp/authorize");
  const params = consent.searchParams;
  expect(params.get("code_challenge_method")).toBe("S256");
  expect(params.get("resource")).toBe(resource);
  expect(params.get("redirect_uri")).toBe(site + T3_CALLBACK);
  const finish = (overrides = {}, browser = cookie, method = "GET") =>
    app.request(site + T3_CALLBACK + "?" + new URLSearchParams({
      state: params.get("state")!, iss: issuer, code: "sample-code", ...overrides,
    }), { method, headers: { cookie: browser, "Sec-Fetch-Site": "cross-site" } });
  return { finish, revoked, exchanged: () => exchanged };
}

test("only the signed-in owner can connect a loopback T3 server or disconnect it", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(async () => { requests++; throw new Error(); }, { preconnect: oldFetch.preconnect });
  for (const url of ["https://example.com/mcp", "http://localhost@example.com/mcp", resource + "?url=wrong",
    resource + "#", resource + "/other", "http://127.0.0.1:99999/mcp", "http://localhost.example.com/mcp"]) {
    expect((await post("/connect", { url })).status).toBe(400);
  }
  for (const path of ["/connect", "/disconnect"]) {
    expect((await post(path, { url: resource }, { authorization: "" })).status).toBe(401);
    expect((await post(path, { url: resource }, { origin: "https://other.example.com" })).status).toBe(403);
  }
  delete process.env.AUTH_PASSWORD;
  expect((await post("/connect", { url: resource })).status).toBe(403);
  expect(requests).toBe(0);
});

test("T3 sign-in binds one callback to the owner browser, state, issuer and PKCE, then disconnect revokes it", async () => {
  const flow = await begin();
  for (const response of [await flow.finish({ iss: "https://example.com" }), await flow.finish({ state: "wrong" }),
    await flow.finish({}, ""), await flow.finish({}, undefined, "HEAD")]) {
    expect(response.headers.get("Location")).toEndWith("=expired");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  }
  expect(flow.exchanged()).toBe(0);
  const success = await flow.finish();
  expect(success.status).toBe(303);
  expect(success.headers.get("Location")).toBe(ROUTES.T3_INTEGRATION + "?connection=connected");
  expect((await flow.finish()).headers.get("Location")).toEndWith("=expired");
  expect(flow.exchanged()).toBe(1);
  expect(t3ConnectionStatus()).toEqual({ state: "connected", url: resource, expiresAt: expect.any(Number) });
  expect(getT3Connection()).toEqual({ url: resource, token: token.access_token });
  expect(await (await post("/disconnect", {})).json()).toEqual({ revoked: true });
  expect(flow.revoked).toEqual([token.access_token]);
  expect(changes).toBe(2);
  expect(t3ConnectionStatus()).toEqual({ state: "disconnected" });
});

test("declined, failed and insufficient reauthorizations keep the working grant until a replacement succeeds", async () => {
  await (await begin()).finish();
  const cancelled = await begin();
  expect((await cancelled.finish({ error: "access_denied" })).headers.get("Location")).toEndWith("=cancelled");
  expect(cancelled.exchanged()).toBe(0);
  const failed = await begin(async () => new Response("Untrusted error", { status: 500 }));
  expect((await failed.finish()).headers.get("Location")).toEndWith("=failed");
  const partial = await begin(async () => Response.json({ ...token, access_token: "partial", scope: "orchestration:read orchestration:operate" }));
  expect((await partial.finish()).headers.get("Location")).toEndWith("=permissions");
  expect(partial.revoked).toEqual(["partial"]);
  expect(changes).toBe(1);
  expect(getT3Connection()?.token).toBe(token.access_token);
  const replaced = await begin(async () => Response.json({ ...token, access_token: "replacement" }));
  expect((await replaced.finish()).headers.get("Location")).toEndWith("=connected");
  expect(replaced.revoked).toEqual([token.access_token]);
  expect(getT3Connection()?.token).toBe("replacement");
});

test("disconnect forgets a grant when T3 is offline and rejects a racing exchange", async () => {
  await (await begin()).finish();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<Response>();
  const flow = await begin(async () => { started.resolve(); return resume.promise; }, async () => { throw new Error("Offline"); });
  const result = flow.finish();
  await started.promise;
  expect(await (await post("/disconnect", {})).json()).toEqual({ revoked: false });
  resume.resolve(Response.json({ ...token, access_token: "delayed" }));
  expect((await result).headers.get("Location")).toEndWith("=expired");
  expect(flow.revoked).toEqual([token.access_token, "delayed"]);
  expect(getT3Connection()).toBeUndefined();
});

test("an expired T3 grant keeps the address for reconnect without giving callers a token", async () => {
  await (await begin()).finish();
  const pending = await begin();
  const expiresAt = Date.now() + token.expires_in * 1000;
  const now = spyOn(Date, "now");
  try {
    now.mockReturnValue(Date.now() + 600_000);
    expect((await pending.finish()).headers.get("Location")).toEndWith("=expired");
    expect(pending.exchanged()).toBe(0);
    now.mockReturnValue(expiresAt);
    expect(t3ConnectionStatus()).toMatchObject({ state: "expired", url: resource });
    expect(getT3Connection()).toBeUndefined();
  } finally {
    now.mockRestore();
  }
});
