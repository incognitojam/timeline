process.env.MCP_TOKENS = "test-token";

import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { getSecret, secretsFilePath } from "../config/secrets";
import { getAppStateDbPath, getTimelineDbPath } from "../db/paths";
import { getAppStateDb } from "../db/app-state";
import { runSourceOnce } from "../sync/once";
import { app } from "./index";

const SENTINEL = "planted-sentinel-0f9c4e2a7b";
const SERVER = "https://jellyfin.example.com/media";
const JSON_HEADERS = { "Content-Type": "application/json" };

function patchJellyfin(settings: Record<string, unknown>) {
  return app.request("/api/sync/sources/jellyfin", { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ settings }) });
}

function putToken(value: string, origin: string | null = "https://jellyfin.example.com") {
  return app.request("/api/secrets/JELLYFIN_TOKEN", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ value, origin }) });
}

async function jellyfinSecret() {
  const { sources } = await (await app.request("/api/sync/sources")).json() as {
    sources: { name: string; secrets: { name: string; source: string | null; origin: string | null; canSet: boolean }[] }[];
  };
  const jellyfin = sources.find((source) => source.name === "jellyfin");
  if (!jellyfin) throw new Error("jellyfin is not listed");
  return jellyfin.secrets[0];
}

const previousToken = process.env.JELLYFIN_TOKEN;
beforeEach(async () => {
  delete process.env.JELLYFIN_TOKEN;
  rmSync(secretsFilePath(), { force: true });
  getAppStateDb().run("DELETE FROM sync_sources WHERE source = 'jellyfin'");
});
afterAll(() => {
  if (previousToken === undefined) delete process.env.JELLYFIN_TOKEN;
  else process.env.JELLYFIN_TOKEN = previousToken;
});

describe("write-only secret routes", () => {
  test("a token is set after its server URL, reported without its value, and replaced or removed", async () => {
    expect(await jellyfinSecret()).toMatchObject({ name: "JELLYFIN_TOKEN", source: null, canSet: false });
    const early = await putToken("first-token");
    expect(early.status).toBe(400);
    expect((await early.json()).error).toBe("Save the Server URL first");

    expect((await patchJellyfin({ url: SERVER })).status).toBe(200);
    const saved = await putToken("first-token");
    expect(saved.status).toBe(200);
    const status = await saved.json();
    expect(status).toEqual({ source: "store", updatedAt: expect.any(String), origin: "https://jellyfin.example.com" });
    expect(JSON.stringify(status)).not.toContain("first-token");
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://jellyfin.example.com" })).toBe("first-token");

    expect((await putToken("second-token")).status).toBe(200);
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://jellyfin.example.com" })).toBe("second-token");

    const removed = await app.request("/api/secrets/JELLYFIN_TOKEN", { method: "DELETE" });
    expect(await removed.json()).toEqual({ source: null, updatedAt: null, origin: null });
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://jellyfin.example.com" })).toBeUndefined();
  });

  test("only declared names are accepted, as one line of text", async () => {
    await patchJellyfin({ url: SERVER });
    expect((await app.request("/api/secrets/AUTH_PASSWORD", { method: "PUT", headers: JSON_HEADERS, body: '{"value":"x"}' })).status).toBe(404);
    expect((await app.request("/api/secrets/AUTH_PASSWORD", { method: "DELETE" })).status).toBe(404);
    expect((await putToken("two\nlines")).status).toBe(400);
    expect((await putToken("   ")).status).toBe(400);
    expect((await app.request("/api/secrets/JELLYFIN_TOKEN", { method: "GET" })).status).toBe(404);
  });

  test("a token is refused when the saved server is not the one it was entered for", async () => {
    await patchJellyfin({ url: SERVER });
    const stale = await putToken("stale-tab-token", "https://old-server.example.com");
    expect(stale.status).toBe(409);
    expect((await putToken("no-origin-token", null)).status).toBe(409);
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://jellyfin.example.com" })).toBeUndefined();
  });

  test("a token is kept when the URL's path changes and forgotten when its origin does", async () => {
    await patchJellyfin({ url: SERVER });
    await putToken("bound-token");
    await patchJellyfin({ url: "https://jellyfin.example.com/other-path" });
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://jellyfin.example.com" })).toBe("bound-token");

    await patchJellyfin({ url: "https://elsewhere.example.net" });
    expect(await jellyfinSecret()).toMatchObject({ source: null, canSet: true });
    expect(readFileSync(secretsFilePath(), "utf8")).not.toContain("bound-token");
  });

  test("with the token in the environment the field is read-only and the environment is used", async () => {
    process.env.JELLYFIN_TOKEN = "environment-token";
    await patchJellyfin({ url: SERVER });
    expect(await jellyfinSecret()).toMatchObject({ source: "environment", origin: null });
    const refused = await putToken("store-token");
    expect(refused.status).toBe(409);
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://elsewhere.example.net" })).toBe("environment-token");
  });

  test("removing it is refused while the environment shadows a stored token, which survives", async () => {
    await patchJellyfin({ url: SERVER });
    await putToken("stored-token");
    process.env.JELLYFIN_TOKEN = "environment-token";
    expect((await app.request("/api/secrets/JELLYFIN_TOKEN", { method: "DELETE" })).status).toBe(409);
    delete process.env.JELLYFIN_TOKEN;
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://jellyfin.example.com" })).toBe("stored-token");
  });

  test("the routes are refused over Funnel and from another site", async () => {
    await patchJellyfin({ url: SERVER });
    const funnel = await app.request("/api/secrets/JELLYFIN_TOKEN", {
      method: "PUT", headers: { ...JSON_HEADERS, "Tailscale-Funnel-Request": "?1" }, body: '{"value":"funnel-token"}',
    });
    expect(funnel.status).toBe(403);
    const crossSite = await app.request("/api/secrets/JELLYFIN_TOKEN", {
      method: "PUT", headers: { ...JSON_HEADERS, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, body: '{"value":"csrf-token"}',
    });
    expect(crossSite.status).toBe(403);
    expect(getSecret("JELLYFIN_TOKEN", { origin: "https://jellyfin.example.com" })).toBeUndefined();
  });
});

describe("a planted secret", () => {
  test("appears in no API response, status payload, sync log, error, MCP reply, MCP call row, database or log line", async () => {
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
      }),
    );
    const bodies: string[] = [];
    const record = async (response: Response | Promise<Response>) => {
      const res = await response;
      bodies.push(`${res.status} ${JSON.stringify([...res.headers])} ${await res.text()}`);
    };

    // A Jellyfin server that echoes the token back: as an error, then as a
    // successful response that isn't JSON, whose parse error would quote it.
    let seen = 0;
    const jellyfin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (req.headers.get("Authorization")?.includes(SENTINEL)) seen++;
        return new Response(`${SENTINEL} ${req.headers.get("Authorization")}`, { status: seen > 1 ? 200 : 500 });
      },
    });
    try {
      const settings = { url: jellyfin.url.href, users: ["1".repeat(32)], timezone: "Europe/London" };
      await record(patchJellyfin(settings));
      await record(putToken(SENTINEL, new URL(jellyfin.url.href).origin));

      // Syncs that fail, recorded in sync_log the way the scheduler records them.
      for (const expected of ["Jellyfin HTTP 500", "Jellyfin sent a response that is not JSON"]) {
        const run = await runSourceOnce("jellyfin", { config: settings });
        bodies.push(JSON.stringify(run));
        expect(run.result?.success).toBe(false);
        expect(run.result?.error).toContain(expected);
      }
      expect(seen).toBe(2);

      for (const path of ["/api/sync/sources", "/api/status", "/status", "/status.md", "/api/status/sync-history?source=jellyfin", "/api/health"]) {
        const res = await app.request(path);
        expect(`${path} ${res.status}`).toBe(`${path} 200`);
        await record(res);
      }
      await record(putToken(SENTINEL));
      await record(app.request("/api/secrets/JELLYFIN_TOKEN", { method: "PUT", headers: JSON_HEADERS, body: `{"value":"${SENTINEL}` }));

      const mcpHeaders = { ...JSON_HEADERS, Accept: "application/json, text/event-stream", Authorization: "Bearer test-token" };
      const init = await app.request("/mcp", {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "leak-test", version: "1" } } }),
      });
      const session = init.headers.get("mcp-session-id");
      expect(session).toBeTruthy();
      bodies.push(await init.text());
      const calls: [string, Record<string, unknown>][] = [
        ["run_sql", { sql: "SELECT name, sql FROM sqlite_master" }],
        ["get_updates", { since: new Date(Date.now() - 86_400_000).toISOString() }],
        ["search_mcp_tool_calls", { session_id: "current" }],
      ];
      const replies: string[] = [];
      for (const [index, [name, args]] of calls.entries()) {
        const res = await app.request("/mcp", {
          method: "POST",
          headers: { ...mcpHeaders, "mcp-session-id": session ?? "" },
          body: JSON.stringify({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name, arguments: args } }),
        });
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain('"isError":true');
        replies.push(text);
      }
      bodies.push(...replies);
      // The history replays this session's earlier calls.
      expect(replies[2]).toContain("run_sql");

      const appState = getAppStateDb();
      const rows = [
        ...appState.query("SELECT * FROM sync_log").all(),
        ...appState.query("SELECT * FROM sync_state").all(),
        ...appState.query("SELECT * FROM sync_sources").all(),
        ...appState.query("SELECT * FROM mcp_tool_calls").all(),
        ...appState.query("SELECT * FROM jobs").all(),
      ];
      expect(rows.length).toBeGreaterThan(0);
      bodies.push(JSON.stringify(rows));
      appState.run("PRAGMA wal_checkpoint(TRUNCATE)");

      for (const text of [...bodies, ...logged]) expect(text).not.toContain(SENTINEL);
      for (const path of [getTimelineDbPath(), getAppStateDbPath(getTimelineDbPath())]) {
        for (const file of [path, `${path}-wal`]) {
          const bytes = await Bun.file(file).exists() ? Buffer.from(await Bun.file(file).arrayBuffer()) : Buffer.alloc(0);
          expect(bytes.includes(SENTINEL)).toBe(false);
        }
      }
      // The only place it is kept.
      expect(readFileSync(secretsFilePath(), "utf8")).toContain(SENTINEL);
    } finally {
      jellyfin.stop(true);
      for (const spy of spies) spy.mockRestore();
    }
  });
});

test("a damaged secrets.json shows as missing credentials for its source without failing the list", async () => {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(secretsFilePath(), "{damaged", { mode: 0o600 });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const res = await app.request("/api/sync/sources");
    expect(res.status).toBe(200);
    expect(await jellyfinSecret()).toMatchObject({ source: null, canSet: false });
  } finally {
    warn.mockRestore();
    rmSync(secretsFilePath(), { force: true });
  }
});
