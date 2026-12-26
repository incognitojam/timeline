import { createHash, randomBytes } from "node:crypto";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { deleteSecret, getSecret, setSecret } from "../config/secrets";
import { ROUTES } from "../shared/page-routes";
import { isLocalT3McpUrl, T3_API, T3_CALLBACK, T3_LOCAL_MCP_URL } from "../shared/t3-integration";
import { checkAuth, isAuthEnabled } from "./auth";
import { ownOrigin } from "./request-guard";

const cookie = "timeline_t3_oauth";
const lifetime = 600;
const secret = "t3-oauth";
const localUrl = z.string().trim().refine(isLocalT3McpUrl).transform(value => new URL(value).origin + "/mcp");
const bearer = z.string().regex(/^[!-~]+$/);
const grant = z.object({ url: localUrl, token: bearer, expiresAt: z.number().int().positive() });

function readGrant() {
  const stored = getSecret(secret);
  if (!stored) return;
  try {
    return grant.parse(JSON.parse(stored));
  } catch {
    throw new Error("Invalid T3 Code connection. Reconnect in Settings.");
  }
}

export function getT3Connection() {
  const value = readGrant();
  if (value && value.expiresAt > Date.now()) return { url: value.url, token: value.token };
}

export function t3ConnectionStatus() {
  const value = readGrant();
  if (!value) return { state: "disconnected" } as const;
  const { url, expiresAt } = value;
  return { state: expiresAt > Date.now() ? "connected" : "expired", url, expiresAt } as const;
}

// Check only public metadata. Registering an OAuth client requires an explicit Connect.
export async function detectT3McpUrl(signal: AbortSignal, url = T3_LOCAL_MCP_URL) {
  if (!isLocalT3McpUrl(url)) return;
  const issuer = new URL(url).origin;
  try {
    const response = await fetch(issuer + "/.well-known/oauth-protected-resource/mcp", {
      credentials: "omit", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(1_500)]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return;
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for await (const chunk of response.body) {
      if ((bytes += chunk.length) > 16 * 1024) return;
      text += decoder.decode(chunk, { stream: true });
    }
    const metadata = z.object({ resource: z.literal(url), authorization_servers: z.array(z.string()) })
      .safeParse(JSON.parse(text + decoder.decode()));
    if (metadata.success && metadata.data.authorization_servers.includes(issuer)) return url;
  } catch {
    // T3 may be closed or a different app may be listening. Offer manual entry.
    return;
  }
}

function origin(c: Context) {
  return ownOrigin(c.req.url, c.req.header("X-Forwarded-Proto"));
}

export function isT3OwnerOrigin(site: string) {
  return site.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(site);
}

// Mounted behind Timeline's /api/* authentication and cross-origin guards.
export const t3OwnerGuard: MiddlewareHandler = async (c, next) => {
  c.header("Cache-Control", "no-store");
  const site = origin(c);
  if (!isAuthEnabled() || c.get("uploadSources") ||
    !isT3OwnerOrigin(site) ||
    (c.req.method !== "GET" && c.req.header("Origin") !== site)) {
    return c.json({ error: "Use the signed-in Timeline web app over HTTPS." }, 403);
  }
  return next();
};

async function revoke(value: z.infer<typeof grant>) {
  if (value.expiresAt <= Date.now()) return true;
  try {
    const result = await fetch(new URL("/oauth/mcp/revoke", value.url), {
      method: "POST", body: new URLSearchParams({ token: value.token }), redirect: "error", signal: AbortSignal.timeout(5_000),
    });
    return result.ok;
  } catch {
    return false;
  }
}

interface Attempt {
  site: string;
  issuer: string;
  clientId: string;
  verifier: string;
  state: string;
  browser: string;
  expires: number;
}

function matchesAttempt(c: Context, attempt: Attempt) {
  return attempt.expires > Date.now() && attempt.site === origin(c) && attempt.issuer === c.req.query("iss") &&
    attempt.state === c.req.query("state") && attempt.browser === getCookie(c, cookie);
}

export function createT3ConnectionRoutes(onConnectionChanged: () => void) {
  // Disconnect and newer sign-ins must win even while registration or exchange is in flight.
  let generation = 0;
  let pending: Attempt | undefined;

  return new Hono()
    .post(T3_API + "/connect", t3OwnerGuard, bodyLimit({ maxSize: 1024 }), async c => {
      const input = z.strictObject({ url: localUrl }).safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ error: `Enter T3 Code’s local MCP URL, such as ${T3_LOCAL_MCP_URL}.` }, 400);
      const current = ++generation;
      pending = undefined;
      const site = origin(c);
      const issuer = new URL(input.data.url).origin;
      const redirect = site + T3_CALLBACK;
      try {
        const response = await fetch(issuer + "/oauth/mcp/register", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_name: "Timeline", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
        });
        if (!response.ok) throw new Error();
        const { client_id: clientId } = z.object({ client_id: z.string().min(1).max(10_240) }).parse(await response.json());
        if (generation !== current) return c.json({ error: "This sign-in has been replaced." }, 409);
        const state = crypto.randomUUID();
        const browser = crypto.randomUUID();
        const verifier = randomBytes(32).toString("base64url");
        const params = new URLSearchParams({
          client_id: clientId, response_type: "code", resource: input.data.url, redirect_uri: redirect, state,
          code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        });
        pending = { site, issuer, clientId, verifier, state, browser, expires: Date.now() + lifetime * 1000 };
        setCookie(c, cookie, browser, { path: T3_CALLBACK, maxAge: lifetime, secure: site.startsWith("https://"), httpOnly: true, sameSite: "Lax" });
        return c.json({ url: issuer + "/oauth/mcp/authorize?" + params });
      } catch {
        return c.json({ error: "Could not reach T3 Code. Check its local MCP URL and try again." }, 503);
      }
    })
    .get(T3_CALLBACK, async c => {
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "no-referrer");
      const finish = (result: string) => c.redirect(ROUTES.T3_INTEGRATION + "?connection=" + result, 303);
      if (c.req.method !== "GET" || !isAuthEnabled() || c.get("uploadSources") || !await checkAuth(c)) return finish("expired");
      const attempt = pending;
      if (!attempt || !matchesAttempt(c, attempt)) return finish("expired");
      pending = undefined;
      const current = generation;
      deleteCookie(c, cookie, { path: T3_CALLBACK, secure: attempt.site.startsWith("https://"), httpOnly: true, sameSite: "Lax" });
      const code = c.req.query("code");
      if (c.req.query("error") === "access_denied") return finish("cancelled");
      if (!code || c.req.query("error")) return finish("failed");
      const url = attempt.issuer + "/mcp";
      try {
        const issued = Date.now();
        const response = await fetch(attempt.issuer + "/oauth/mcp/token", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
          body: new URLSearchParams({
            grant_type: "authorization_code", client_id: attempt.clientId, code, redirect_uri: attempt.site + T3_CALLBACK,
            code_verifier: attempt.verifier, resource: url,
          }),
        });
        if (!response.ok) return finish("failed");
        const data = z.object({
          access_token: bearer, token_type: z.literal("Bearer"), expires_in: z.int().positive(), scope: z.string(),
        }).parse(await response.json());
        const next = grant.parse({ url, token: data.access_token, expiresAt: issued + data.expires_in * 1000 });
        // Only Full access includes settings:write in T3's issued scopes.
        if (generation !== current || !data.scope.split(" ").includes("settings:write")) {
          await revoke(next);
          return finish(generation !== current ? "expired" : "permissions");
        }
        const previous = readGrant();
        try {
          onConnectionChanged();
          setSecret(secret, JSON.stringify(next));
        } catch {
          await revoke(next);
          return finish("failed");
        }
        if (previous && previous.token !== next.token) await revoke(previous);
        return finish("connected");
      } catch {
        return finish("failed");
      }
    })
    .post(T3_API + "/disconnect", t3OwnerGuard, async c => {
      generation++;
      pending = undefined;
      const previous = readGrant();
      onConnectionChanged();
      deleteSecret(secret);
      return c.json({ revoked: !previous || await revoke(previous) });
    });
}
