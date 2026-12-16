import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import { beginHealthConnection } from "../platforms/google/health/parser";
import { GOOGLE_HEALTH_CONNECT, MAX_OAUTH_CLIENT_BYTES, OAUTH_WEB_CALLBACK } from "../shared/oauth";
import { checkAuth, isAuthEnabled } from "./auth";
import { ownOrigin } from "./request-guard";

const lifetime = 600;
const cookie = "timeline_oauth";

function origin(c: Context) {
  return ownOrigin(c.req.url, c.req.header("X-Forwarded-Proto"));
}

export function createOAuthRoutes() {
  // One pending sign-in for the single owner. Starting again invalidates the old link.
  let pending: {
    state: string;
    browser: string;
    origin: string;
    expires: number;
    flow: NonNullable<Awaited<ReturnType<typeof beginHealthConnection>>>;
  } | undefined;

  return new Hono()
    .post(GOOGLE_HEALTH_CONNECT, bodyLimit({ maxSize: MAX_OAUTH_CLIENT_BYTES }), async c => {
      c.header("Cache-Control", "no-store");
      const site = origin(c);
      const secure = site.startsWith("https://");
      if (!isAuthEnabled() || c.get("uploadSources") || c.req.header("Origin") !== site ||
        (!secure && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(site))) {
        return c.json({ error: "Use the signed-in Timeline web app over HTTPS." }, 403);
      }
      try {
        const { client, sameAccount } = z.strictObject({
          client: z.unknown().optional(),
          sameAccount: z.boolean().default(false),
        }).parse(await c.req.json());
        const flow = await beginHealthConnection(site + OAUTH_WEB_CALLBACK, client, sameAccount);
        if (!flow) return c.json({ error: "confirm_account" }, 409);
        const state = crypto.randomUUID();
        const browser = crypto.randomUUID();
        const url = new URL(flow.url);
        url.searchParams.set("state", state);
        pending = { state, browser, origin: site, expires: Date.now() + lifetime * 1000, flow };
        setTimeout(() => {
          if (pending?.state === state) pending = undefined;
        }, lifetime * 1000).unref();
        setCookie(c, cookie, browser, { path: OAUTH_WEB_CALLBACK, maxAge: lifetime, secure, httpOnly: true, sameSite: "Lax" });
        return c.json({ url: url.href });
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof SyntaxError) {
          return c.json({ error: "Select a Google Web application client JSON file." }, 400);
        }
        return c.json({ error: "Could not start Google sign-in." }, 503);
      }
    })
    // Google returns via a cross-site top-level navigation, outside the /api origin guard.
    .get(OAUTH_WEB_CALLBACK, async c => {
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "no-referrer");
      const finish = (result: string) => c.redirect(`/sync/google-health?tab=settings&connection=${result}`, 303);
      if (c.req.method !== "GET" || !isAuthEnabled() || c.get("uploadSources") || !await checkAuth(c)) return finish("expired");
      const attempt = pending;
      if (!attempt || attempt.origin !== origin(c) ||
        attempt.expires <= Date.now() || attempt.state !== c.req.query("state") ||
        attempt.browser !== getCookie(c, cookie)) return finish("expired");
      pending = undefined;
      deleteCookie(c, cookie, { path: OAUTH_WEB_CALLBACK, secure: attempt.origin.startsWith("https://"), httpOnly: true, sameSite: "Lax" });
      const code = c.req.query("code");
      if (c.req.query("error") === "access_denied") return finish("cancelled");
      if (!code || c.req.query("error")) return finish("failed");
      try {
        return finish(await attempt.flow.complete(code, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(27_000)])));
      } catch {
        return finish("failed");
      }
    });
}
