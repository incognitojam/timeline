import type { MiddlewareHandler } from "hono";
import { isIP } from "node:net";
import type { ServerConfig } from "../config/types";

/**
 * DNS rebinding needs a hostname whose DNS the attacker controls, so the Host
 * guard accepts IP literals, localhost, Tailscale MagicDNS names (Serve keeps
 * the browser's Host, and ts.net answers come from Tailscale, never an
 * attacker), and the hosts the configuration names.
 */
export function createHostGuard(server: Pick<ServerConfig, "host" | "public_url" | "allowed_hosts">): MiddlewareHandler {
  const configured = new Set<string>();
  const add = (host: string) => configured.add(normalizeHost(host));
  if (!isWildcard(server.host)) add(server.host);
  if (server.public_url) add(new URL(server.public_url).hostname);
  if (server.allowed_hosts !== undefined) {
    if (!Array.isArray(server.allowed_hosts) || server.allowed_hosts.some((host) => typeof host !== "string" || !host.trim())) {
      throw new Error("[server] allowed_hosts must be an array of host names");
    }
    for (const host of server.allowed_hosts) add(host);
  }

  return async (c, next) => {
    const host = normalizeHost(new URL(c.req.url).hostname);
    if (isIP(host.replace(/^\[|\]$/g, "")) || host === "localhost" || host.endsWith(".ts.net") || configured.has(host)) {
      return next();
    }
    logRefused(c.req.method, "host");
    return c.json({
      error: `Host ${host} is not one this service answers on. Set [server] public_url or add it to [server] allowed_hosts in config.toml.`,
    }, 403);
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuses API requests a browser sent from another origin, so the session
 * cookie or cached Basic credentials can't be spent by another site,
 * including another port on localhost (same-site, so SameSite=Lax lets the
 * cookie through). Fetch metadata refuses reads too, since some GETs act:
 * /api/status/trigger-sync starts a sync. A browser without it is judged by
 * Origin on writes. A request with neither is not from a browser and passes;
 * so does an upload a token authenticated.
 */
export const originGuard: MiddlewareHandler = async (c, next) => {
  if (c.get("uploadSources")) return next();

  const site = c.req.header("Sec-Fetch-Site");
  const origin = c.req.header("Origin");
  const allowed = site !== undefined
    ? site === "same-origin" || site === "none"
    : SAFE_METHODS.has(c.req.method) || origin === undefined || origin.toLowerCase() === ownOrigin(c.req.url, c.req.header("X-Forwarded-Proto"));
  if (allowed) return next();

  logRefused(c.req.method, "cross-origin");
  return c.json({ error: "Cross-origin requests to Timeline's API are refused" }, 403);
};

/** The origin the browser addressed: Tailscale Serve terminates TLS and says so in X-Forwarded-Proto. */
export function ownOrigin(requestUrl: string, forwardedProto: string | undefined): string {
  const url = new URL(requestUrl);
  const scheme = forwardedProto?.split(",")[0].trim().toLowerCase() || url.protocol.slice(0, -1);
  return `${scheme}://${url.host}`.toLowerCase();
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

function isWildcard(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "[::]";
}

// Paths stay out of the log: API paths can name people, and a legacy MCP
// URL carries its token.
function logRefused(method: string, reason: "host" | "cross-origin"): void {
  console.warn(JSON.stringify({ timestamp: new Date().toISOString(), event: "request.refused", reason, method }));
}
