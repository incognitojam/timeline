import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { app } from "./index";
import { resetRefusedMcpLogForTests } from "./mcp-http";

const FUNNEL = { "Tailscale-Funnel-Request": "?1" };
const MCP = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const initialize = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
});

let previous: string | undefined;
beforeEach(() => {
  resetRefusedMcpLogForTests();
  previous = process.env.MCP_TOKENS;
  process.env.MCP_TOKENS = "example-token";
});
afterEach(() => {
  if (previous === undefined) delete process.env.MCP_TOKENS;
  else process.env.MCP_TOKENS = previous;
});

test("Funnel serves only MCP and locks a source out after repeated wrong tokens", async () => {
  const headers = { ...FUNNEL, "mcp-session-id": "unknown-session" };
  for (const path of ["/", "/api/health", "/api/memory/import", "/status", "/mcp/a/b"]) {
    const denied = await app.request(path, { headers });
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe("Forbidden");
  }
  expect((await app.request("/mcp", { headers, method: "OPTIONS" })).status).toBe(204);
  const initialized = await app.request("/mcp", {
    method: "POST",
    headers: { ...FUNNEL, ...MCP, Authorization: "Bearer example-token" },
    body: initialize,
  });
  expect(initialized.status).toBe(200);
  expect(initialized.headers.get("mcp-session-id")).toBeTruthy();
  for (let i = 0; i < 9; i++) {
    expect((await app.request("/mcp", { headers: { ...headers, Authorization: "Bearer wrong-token" } })).status).toBe(401);
  }
  const locked = await app.request("/mcp/invalid", { headers });
  expect(locked.status).toBe(429);
  expect(locked.headers.get("Retry-After")).toBe("900");
  expect((await app.request("/mcp/invalid", {
    headers: { ...headers, "X-Forwarded-For": "192.0.2.1" },
  })).status).toBe(401);
  expect((await app.request("/mcp/example-token", { headers })).status).toBe(429);
  expect((await app.request("/mcp/example-token", {
    headers: { "mcp-session-id": "unknown-session" },
  })).status).toBe(404);
});

test("requests without credentials get a Bearer challenge and never lock a source out", async () => {
  const headers = { ...FUNNEL, "X-Forwarded-For": "192.0.2.20" };
  for (let i = 0; i < 15; i++) {
    const probe = await app.request("/mcp", { method: "POST", headers: { ...headers, ...MCP }, body: initialize });
    expect(probe.status).toBe(401);
    expect(probe.headers.get("WWW-Authenticate")).toBe("Bearer");
  }
  const connected = await app.request("/mcp", {
    method: "POST",
    headers: { ...headers, ...MCP, Authorization: "Bearer example-token" },
    body: initialize,
  });
  expect(connected.status).toBe(200);
});

test("OAuth discovery probes over Funnel get a 404", async () => {
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/mcp",
  ]) {
    const res = await app.request(path, { headers: FUNNEL });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Not Found");
  }
});

test("refused MCP requests are logged without the token, the Authorization value, the path or the source", async () => {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
  try {
    await app.request("/mcp", {
      method: "POST",
      headers: {
        ...FUNNEL, ...MCP, "X-Forwarded-For": "192.0.2.30", Authorization: "Bearer wrong-secret-value",
        "User-Agent": `Example-Client/1.0 ${"x".repeat(200)}`, "MCP-Protocol-Version": "2025-06-18",
      },
      body: initialize,
    });
    await app.request("/mcp/wrong-path-secret", { headers: { ...FUNNEL, "X-Forwarded-For": "192.0.2.30" } });
    await app.request("/.well-known/oauth-protected-resource", { headers: FUNNEL });
    await app.request("/some-secret-path?token=query-secret", { headers: FUNNEL });
  } finally {
    spy.mockRestore();
  }
  const refused = lines.filter(line => line.includes('"mcp.refused"')).map(line => JSON.parse(line));
  expect(refused).toHaveLength(4);
  expect(refused[0]).toMatchObject({
    method: "POST", path: "mcp", status: 401, funnel: true, authorization: "bearer",
    userAgent: `Example-Client/1.0 ${"x".repeat(80)}`.slice(0, 80), mcpProtocolVersion: "2025-06-18",
  });
  expect(refused[0].source).toMatch(/^[0-9a-f]{8}$/);
  expect(refused[1]).toMatchObject({ method: "GET", path: "mcp-path-token", status: 401, authorization: "none" });
  expect(refused[1].source).toBe(refused[0].source);
  expect(refused[2]).toMatchObject({ path: "well-known", status: 404, source: null });
  expect(refused[3]).toMatchObject({ path: "other", status: 403 });
  const text = lines.join("\n");
  for (const secret of ["wrong-secret-value", "wrong-path-secret", "192.0.2.30", "some-secret-path", "query-secret"]) expect(text).not.toContain(secret);
});

test("refused-request logging is capped per minute and reports what it dropped", async () => {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
  const now = spyOn(Date, "now");
  try {
    now.mockReturnValue(Date.UTC(2030, 0, 1, 0, 0, 0));
    for (let i = 0; i < 70; i++) await app.request("/flood", { headers: FUNNEL });
    now.mockReturnValue(Date.UTC(2030, 0, 1, 0, 1, 0));
    await app.request("/flood", { headers: FUNNEL });
  } finally {
    now.mockRestore();
    spy.mockRestore();
  }
  const events = lines.filter(line => line.includes('"mcp.refused')).map(line => JSON.parse(line));
  expect(events.filter(e => e.event === "mcp.refused")).toHaveLength(61);
  expect(events.filter(e => e.event === "mcp.refused.suppressed")).toEqual([
    expect.objectContaining({ minute: "2030-01-01T00:00:00.000Z", count: 10 }),
  ]);
});

// Every test file in a run shares the cap; each test starts with a fresh count.
test("a flood in an earlier test does not hide the next test's refusals", async () => {
  const minute = Date.UTC(2031, 0, 1, 0, 0, 0);
  async function refusedLinesAt(time: number, requests: number) {
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
    const now = spyOn(Date, "now").mockReturnValue(time);
    try {
      for (let i = 0; i < requests; i++) await app.request("/flood", { headers: FUNNEL });
    } finally {
      now.mockRestore();
      spy.mockRestore();
    }
    return lines.filter(line => line.includes('"mcp.refused"'));
  }
  expect(await refusedLinesAt(minute, 75)).toHaveLength(60);
  resetRefusedMcpLogForTests();
  expect(await refusedLinesAt(minute + 30_000, 4)).toHaveLength(4);
});

test("health reports only authenticated MCP requests over Funnel as public use", async () => {
  const lastPublicCallAt = async () => (await (await app.request("/api/health")).json()).mcp.lastPublicCallAt;
  const call = (headers: Record<string, string>) =>
    app.request("/mcp", { method: "POST", headers: { ...MCP, "X-Forwarded-For": "192.0.2.40", ...headers }, body: initialize });
  const now = spyOn(Date, "now");
  try {
    now.mockReturnValue(Date.UTC(2031, 0, 1));
    expect((await call({ ...FUNNEL, Authorization: "Bearer example-token" })).status).toBe(200);
    expect(await lastPublicCallAt()).toBe(Date.UTC(2031, 0, 1) / 1000);
    now.mockReturnValue(Date.UTC(2031, 0, 2));
    expect((await call(FUNNEL)).status).toBe(401);
    expect((await call({ ...FUNNEL, Authorization: "Bearer wrong-token" })).status).toBe(401);
    expect((await call({ Authorization: "Bearer example-token" })).status).toBe(200);
    expect(await lastPublicCallAt()).toBe(Date.UTC(2031, 0, 1) / 1000);
  } finally {
    now.mockRestore();
  }
});
