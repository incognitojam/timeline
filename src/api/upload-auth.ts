import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getAppStateDb } from "../db/app-state";
import { FUNNEL_HEADER } from "./mcp-http";
import { getMcpBearerToken, tokenSha256 } from "./mcp-tokens";

interface UploadToken {
  id: number;
  label: string;
  sources: string;
  tailnet_login: string;
}

declare module "hono" {
  interface ContextVariableMap {
    uploadSources?: string[];
  }
}

const windows = new Map<number, { until: number; count: number }>();
const limitBody = bodyLimit({
  maxSize: 5 * 1024 * 1024,
  onError: c => c.json({ error: "upload_too_large" }, 413),
});

function rateLimit(id: number): number {
  const now = Date.now();
  let window = windows.get(id);
  if (!window || window.until <= now) {
    for (const [key, previous] of windows) {
      if (previous.until <= now) windows.delete(key);
    }
    window = { until: now + 3600_000, count: 0 };
    windows.set(id, window);
  }
  return ++window.count > 120 ? Math.ceil((window.until - now) / 1000) : 0;
}

// Confirm only a backup the phone can identify by its encrypted contents.
function confirmedWhatsAppImport(sources: string[], digest: string | undefined) {
  const source = "whatsapp";
  if (!digest || !sources.includes(source) || !/^[a-f0-9]{64}$/.test(digest)) return;
  return getAppStateDb().query<{ time: string }, [string, string]>(`
    SELECT strftime('%Y-%m-%dT%H:%M:%SZ', p.processed_at) AS time
    FROM processed_files p JOIN inbox_sources i ON i.name = p.source
    WHERE p.source = ? AND p.file_hash = ? AND p.detected_type = 'whatsapp-backup'
      AND json_extract(i.config, '$.parser') = p.detected_type
      AND coalesce(json_extract(i.config, '$.enabled'), 1) = 1
  `).get(source, digest)?.time;
}

function companionBuild(value: string | undefined) {
  return value && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : null;
}

export const uploadAuth: MiddlewareHandler<{ Bindings: { peerAddress?: string } }> = async (c, next) => {
  const secret = getMcpBearerToken(c.req.header("Authorization") ?? null);
  if (!secret?.startsWith("tlu_")) return next();

  const db = getAppStateDb();
  const token = db.query<UploadToken, [string]>(
    "SELECT id, label, sources, tailnet_login FROM upload_tokens WHERE token_sha256=? AND revoked_at IS NULL"
  ).get(tokenSha256(secret));
  if (!token) return c.json({ error: "Unauthorized" }, 401);

  const login = c.req.header("Tailscale-User-Login");
  const peer = c.env?.peerAddress;
  const loopback = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  if (!login || !loopback || c.req.raw.headers.has(FUNNEL_HEADER)) {
    return c.json({ error: "tailnet_only" }, 403);
  }
  if (login !== token.tailnet_login) return c.json({ error: "login_mismatch" }, 403);

  const retryAfter = rateLimit(token.id);
  if (retryAfter) {
    c.header("Retry-After", String(retryAfter));
    return c.json({ error: "rate_limited" }, 429);
  }

  const sources: string[] = JSON.parse(token.sources);
  if (c.req.method === "GET" && c.req.path === "/api/upload/whoami") {
    const whatsappImportedAt = confirmedWhatsAppImport(sources, c.req.header("X-Timeline-WhatsApp-SHA256"));
    c.header("Cache-Control", "private, no-store");
    c.res = c.json({ label: token.label, sources, tailnet_login: login, whatsappImportedAt });
  } else if (c.req.method === "POST" && c.req.path === "/api/inbox/upload") {
    c.set("uploadSources", sources);
    const limited = await limitBody(c, next);
    if (limited instanceof Response) return limited;
  } else if (c.req.method === "PUT" && c.req.path.startsWith("/api/inbox/upload/")) {
    // The route streams the body to disk and enforces its own limit.
    c.set("uploadSources", sources);
    await next();
  } else {
    return c.json({ error: "forbidden" }, 403);
  }
  if (c.res.ok) {
    db.run("UPDATE upload_tokens SET last_used_at=CURRENT_TIMESTAMP, companion_build=? WHERE id=?", [
      companionBuild(c.req.header("X-Timeline-Companion-Build")), token.id,
    ]);
  }
  return c.res;
};
