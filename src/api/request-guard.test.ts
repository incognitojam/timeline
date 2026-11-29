process.env.MCP_TOKENS = "test-token";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { getAppStateDb } from "../db/app-state";
import { app } from "./index";
import { createHostGuard } from "./request-guard";

const LOCAL = "http://127.0.0.1:3001";
const TAILNET = "https://timeline.example.ts.net";
// A harmless write: it clears a cookie and changes nothing else.
const WRITE = "/api/auth/logout";

function post(base: string, headers: Record<string, string> = {}) {
  return app.request(`${base}${WRITE}`, { method: "POST", headers });
}

let previousPassword: string | undefined;
beforeEach(() => {
  previousPassword = process.env.AUTH_PASSWORD;
  process.env.AUTH_PASSWORD = "example-password";
});
afterEach(() => {
  if (previousPassword === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = previousPassword;
});

describe("cross-origin writes", () => {
  test("the web app served by the service writes; another localhost port can't", async () => {
    expect((await post(LOCAL, { Origin: LOCAL, "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    const refused = await post(LOCAL, { Origin: "http://127.0.0.1:5173", "Sec-Fetch-Site": "same-site" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Cross-origin requests to Timeline's API are refused" });
  });

  test("the web app over Tailscale Serve writes; another site can't", async () => {
    expect((await post(TAILNET, { Origin: TAILNET, "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await post(TAILNET, { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  });

  test("a browser without fetch metadata is judged by its full Origin", async () => {
    expect((await post(TAILNET, { Origin: TAILNET, "X-Forwarded-Proto": "https" })).status).toBe(200);
    expect((await post(TAILNET, { Origin: "http://timeline.example.ts.net", "X-Forwarded-Proto": "https" })).status).toBe(403);
    expect((await post(LOCAL, { Origin: LOCAL })).status).toBe(200);
    expect((await post(TAILNET, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(LOCAL, { Origin: "null" })).status).toBe(403);
  });

  test("curl and scripts, which send no Origin, authenticate and write as before", async () => {
    const write = (password: string, headers: Record<string, string> = {}) => app.request(`${LOCAL}/api/settings/network`, {
      method: "PUT",
      headers: { Authorization: `Basic ${btoa(`:${password}`)}`, "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ blockedNetworks: [] }),
    });
    expect((await write("example-password")).status).toBe(200);
    expect((await write("wrong-password")).status).toBe(401);
    expect((await write("example-password", { Origin: "https://evil.example" })).status).toBe(403);
  });

  test("a GET that acts is refused from another site and works from the app", async () => {
    const queued = () => (getAppStateDb().query("SELECT COUNT(*) AS n FROM jobs WHERE source = 'backup'").get() as { n: number }).n;
    const before = queued();
    const basic = { Authorization: `Basic ${btoa(":example-password")}` };
    const trigger = (headers: Record<string, string>) =>
      app.request(`${LOCAL}/api/status/trigger-sync?source=backup`, { headers: { ...basic, ...headers } });
    for (const method of ["GET", "HEAD"]) {
      const crossSite = await app.request(`${LOCAL}/api/status/trigger-sync?source=backup`, {
        method,
        headers: { ...basic, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" },
      });
      expect(crossSite.status).toBe(403);
    }
    expect(queued()).toBe(before);
    const fromApp = await trigger({ "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate" });
    expect(fromApp.status).toBeLessThan(400);
    expect(queued()).toBe(before + 1);
  });

  test("reads from the app, a bookmark or a script are not affected", async () => {
    const callers: Record<string, string>[] = [{ "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "none" }, {}];
    for (const headers of callers) {
      expect((await app.request(`${LOCAL}/api/health`, { headers })).status).toBe(200);
    }
  });

  test("MCP clients authenticate with their token whatever their Origin", async () => {
    const res = await app.request(`${LOCAL}/mcp`, {
      method: "POST",
      headers: {
        Origin: "https://client.example",
        "Sec-Fetch-Site": "cross-site",
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"protocolVersion"');
  });

  test("a refusal is logged without the path", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await app.request(`${LOCAL}/api/identities/alice@example.com/link`, {
        method: "POST", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      });
      await app.request("http://rebind.example/mcp/test-token");
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { timestamp: expect.any(String), event: "request.refused", reason: "cross-origin", method: "POST" },
        { timestamp: expect.any(String), event: "request.refused", reason: "host", method: "GET" },
      ]);
      expect(lines.join("\n")).not.toContain("alice@example.com");
      expect(lines.join("\n")).not.toContain("test-token");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Host guard", () => {
  test("loopback, IP literals and tailnet names are answered; other names are refused", async () => {
    for (const base of [LOCAL, "http://localhost:3001", "http://[::1]:3001", "http://192.0.2.10:3001", TAILNET]) {
      expect((await app.request(`${base}/api/health`)).status).toBe(200);
    }
    const rebound = await app.request("http://rebind.example:3001/api/health");
    expect(rebound.status).toBe(403);
    expect((await rebound.json()).error).toContain("allowed_hosts");
    expect((await app.request("http://rebind.example:3001/mcp", { method: "POST" })).status).toBe(403);
  });

  test("Funnel requests keep reaching MCP under the node's name", async () => {
    const res = await app.request(`${TAILNET}/api/health`, { headers: { "Tailscale-Funnel-Request": "?1" } });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("Forbidden");
  });

  test("configured hosts are answered", async () => {
    const guarded = new Hono()
      .use("*", createHostGuard({
        host: "0.0.0.0",
        public_url: "https://timeline.example.com",
        allowed_hosts: ["Proxy.Example.org."],
      }))
      .get("*", (c) => c.text("ok"));
    for (const host of ["timeline.example.com", "proxy.example.org"]) {
      expect((await guarded.request(`http://${host}/`)).status).toBe(200);
    }
    expect((await guarded.request("http://0.0.0.0.example/")).status).toBe(403);
    expect(() => createHostGuard({ host: "127.0.0.1", allowed_hosts: "proxy.example.org" as unknown as string[] })).toThrow(
      "allowed_hosts",
    );
  });
});
