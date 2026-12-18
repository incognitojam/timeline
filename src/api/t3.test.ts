import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { deleteSecret, setSecret } from "../config/secrets";
import { getAppStateDb } from "../db/app-state";
import { T3_AGENT_LABEL, T3_API, T3_LOCAL_MCP_URL, type T3Integration } from "../shared/t3-integration";
import { digest, publish } from "../workspaces/files";
import { agentGrant, T3_AGENT_KEY } from "../workspaces/t3-grant";
import type { t3Projects } from "../workspaces/t3-projects";
import { authMiddleware } from "./auth";
import { app } from "./index";
import { mcpAccess, revokeMcpToken } from "./mcp-tokens";
import { createT3Integration } from "./t3";

const password = process.env.AUTH_PASSWORD;
const site = "https://localhost";
const headers = { authorization: "Basic " + btoa(":synthetic"), origin: site, "Content-Type": "application/json" };
const connection = { url: "http://localhost:3773/mcp", token: "sample-setup", expiresAt: Date.now() + 60_000 };
const personal = { owner: "personal", folder: "personal", title: "Personal chat" };
const other = { owner: digest("other"), folder: "personal--project", title: "Personal" };
let root: string;

beforeEach(() => { process.env.AUTH_PASSWORD = "synthetic"; });
afterEach(() => {
  if (password === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = password;
  deleteSecret("t3-oauth");
  deleteSecret(T3_AGENT_KEY);
  getAppStateDb().run("DELETE FROM mcp_tokens WHERE label = ?", [T3_AGENT_LABEL]);
  getAppStateDb().run("DELETE FROM app_settings WHERE key = 't3-workspaces'");
  if (root) {
    for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const path = join(root, name);
      if (lstatSync(path).isDirectory()) chmodSync(path, 0o700);
    }
  }
});

function setup() {
  root = mkdtempSync(join(tmpdir(), "t3-workspaces-"));
  const writes: string[] = [];
  for (const space of [personal, other]) publish(root, space.folder, space.owner, new Map([["PROJECT.md", "private"]]), true);
  setSecret("t3-oauth", JSON.stringify(connection));
  const projects: typeof t3Projects = async (_connection, adapter, spaces, ids) => {
    expect(JSON.stringify(adapter)).not.toContain(connection.token);
    return spaces.map(space => {
      if (!ids?.has(space.id)) return { id: space.id, status: "missing" };
      adapter.beforeWrite?.(space.id);
      writes.push(space.path);
      return { id: space.id, status: "ready" };
    });
  };
  function start() {
    const integration = createT3Integration(projects, () => ({ command: "/bin/bun", script: "/app/t3-stdio.js" }));
    const api = new Hono().use("/api/*", authMiddleware).route("/", integration.routes);
    return {
      update: (...spaces: typeof personal[]) => integration.publish(root, 3001, spaces),
      publish: integration.publish,
      get: async () => (await api.request(site + T3_API, { headers })).json() as Promise<T3Integration>,
      post: (path: string, body: object) => api.request(site + T3_API + path, { method: "POST", headers, body: JSON.stringify(body) }),
    };
  }
  return { ...start(), start, writes, root };
}

test("only the owner can discover T3, with one local public metadata request and no sign-in", async () => {
  const issuer = new URL(T3_LOCAL_MCP_URL).origin;
  using fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    resource: T3_LOCAL_MCP_URL, authorization_servers: [issuer],
  }));
  expect((await app.request(site + T3_API)).status).toBe(401);
  expect(fetch).not.toHaveBeenCalled();
  const response = await app.request(site + T3_API + "?url=https://example.com/mcp", { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(await response.json()).toMatchObject({
    connection: { state: "disconnected", detectedUrl: T3_LOCAL_MCP_URL }, workspaces: [],
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(issuer + "/.well-known/oauth-protected-resource/mcp", {
    credentials: "omit", redirect: "error", signal: expect.any(AbortSignal),
  });
  expect(agentGrant()).toBeUndefined();
  expect((await app.request(site + T3_API + "/automatic", {
    method: "POST", headers: { ...headers, origin: "https://example.org" }, body: '{"enabled":true}',
  })).status).toBe(403);
});

test("unavailable, malformed, oversized or mismatched T3 metadata leaves manual setup available", async () => {
  const issuer = new URL(T3_LOCAL_MCP_URL).origin;
  const valid = { resource: T3_LOCAL_MCP_URL, authorization_servers: [issuer] };
  using fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
  for (const reply of [
    Response.json(valid, { status: 503 }), new Response("not json"),
    Response.json({ ...valid, padding: "x".repeat(20_000) }),
    Response.json({ ...valid, resource: "https://example.com/mcp" }),
    Response.json({ ...valid, authorization_servers: ["https://example.com"] }), undefined,
  ]) {
    if (reply) fetch.mockResolvedValueOnce(reply);
    const response = await app.request(site + T3_API, { headers });
    expect(response.status).toBe(200);
    expect((await response.json()).connection).toEqual({ state: "disconnected" });
  }
});

test("only current published folders qualify, even if a folder is replaced after listing", async () => {
  const { update, root, get, post, writes } = setup();
  await update(personal, other);
  const list = await get();
  const id = list.workspaces[1].id;
  expect(JSON.stringify(list)).not.toContain(root);
  expect(JSON.stringify(list)).not.toContain(connection.token);
  expect((await post("/add", { ids: [id], path: root })).status).toBe(400);
  await update(personal);
  expect((await post("/add", { ids: [id] })).status).toBe(400);
  await update(personal, other);
  renameSync(join(root, other.folder), join(root, "moved"));
  symlinkSync(join(root, "moved"), join(root, other.folder));
  expect((await post("/add", { ids: [id] })).status).toBe(503);
  expect(writes).toEqual([]);
  expect(agentGrant()).toBeUndefined();
});

test("setup expiry and disconnect leave MCP intact, but revoking the agent requires explicit restoration", async () => {
  using fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
  const { update, get, post, publish, root } = setup();
  await update(personal);
  const ids = (await get()).workspaces.map(space => space.id);
  expect(agentGrant()).toBeUndefined();
  expect((await post("/add", { ids })).status).toBe(200);
  const { token } = agentGrant()!;
  expect(mcpAccess(token)).toMatchObject({ label: T3_AGENT_LABEL, readOnly: false, tailnetOnly: true });
  await publish(root, 3002, [personal]);
  expect(agentGrant()).toEqual({ port: 3002, token });
  expect(JSON.stringify(await get())).not.toContain(token);
  expect(revokeMcpToken(T3_AGENT_LABEL)).toBe(true);
  expect((await post("/add", { ids })).status).toBe(409);
  expect((await get()).restoreAccess).toBe(true);
  expect((await post("/restore", {})).status).toBe(200);
  const next = agentGrant()!.token;
  expect(mcpAccess(token)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  const custom = "http://127.0.0.1:8123";
  const url = custom + "/mcp";
  setSecret("t3-oauth", JSON.stringify({ ...connection, url, expiresAt: 1 }));
  fetch.mockResolvedValueOnce(Response.json({ resource: url, authorization_servers: [custom] }));
  expect((await get()).connection).toMatchObject({ state: "expired", url, detectedUrl: url });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([custom + "/.well-known/oauth-protected-resource/mcp"]);
  expect((await get()).connection).toEqual({ state: "expired", url, expiresAt: 1 });
  expect((await post("/add", { ids })).status).toBe(503);
  expect((await post("/disconnect", {})).status).toBe(200);
  expect((await get()).connection.state).toBe("disconnected");
  expect(mcpAccess(next)?.label).toBe(T3_AGENT_LABEL);
  deleteSecret(T3_AGENT_KEY);
  expect((await get()).restoreAccess).toBe(true);
  expect((await post("/restore", {})).status).toBe(409);
});

test("automatic setup covers future projects once, respecting earlier omissions and removals across restarts", async () => {
  const { update, post, writes, start, root } = setup();
  await update(personal);
  expect((await post("/automatic", { enabled: true })).status).toBe(200);
  await update(personal, other);
  expect(writes).toEqual([join(root, other.folder)]);
  const restarted = start();
  await restarted.update(personal);
  await restarted.update(personal, other);
  expect((await restarted.post("/automatic", { enabled: false })).status).toBe(200);
  await restarted.update(personal, other, { ...other, owner: digest("new"), folder: "new" });
  expect(writes).toHaveLength(1);
  expect((await restarted.get()).automatic).toBe(false);
});
