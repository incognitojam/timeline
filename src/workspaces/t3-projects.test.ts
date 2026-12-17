import { expect, test } from "bun:test";
import { t3Projects } from "./t3-projects";

const adapter = { command: "/opt/timeline", args: ["mcp"] };
const spaces = ["personal", "personal--project", "archive", "custom", "disabled", "configured", "other"].map((id) =>
  ({ id, title: id.split("--")[0], path: `/workspaces/${id}` }));
const all = new Set(spaces.map((space) => space.id));

type Tool = { name: string; arguments: Record<string, unknown> };
function fakeT3(call: (tool: Tool) => unknown) {
  const calls: Tool[] = [];
  let closed = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/mcp" || req.headers.get("authorization") !== "Bearer synthetic") {
        return new Response(null, { status: 401 });
      }
      if (req.method === "DELETE" && req.headers.get("mcp-session-id") === "test") {
        closed++;
        return new Response(null, { status: 204 });
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await req.json() as { id: number; method: string; params: Tool };
      const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": "test" } });
      if (method === "initialize") return respond({
        protocolVersion: "2025-11-25", serverInfo: { name: "T3", version: "1" }, capabilities: { tools: {} },
      });
      if (req.headers.get("mcp-session-id") !== "test") return new Response(null, { status: 404 });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      calls.push(params);
      const result = call(params);
      if (result instanceof Response) return result;
      if (result instanceof Error) return respond({ isError: true, content: [{ type: "text", text: JSON.stringify({ code: result.message }) }] });
      if (params.name === "t3_project_list") {
        const envelope = { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } };
        return new Response(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return respond({ content: [], structuredContent: result });
    },
  });
  return {
    calls, closed: () => closed, connection: { url: new URL("/mcp", server.url).href, token: "synthetic" },
    [Symbol.dispose]: () => server.stop(true),
  };
}

const project = (id: string, workspaceRoot: string) => ({ id, title: "Renamed", workspaceRoot, deletedAt: null, archivedAt: null });

test("lists all pages, matches folders, provisions only selected projects and respects existing settings", async () => {
  const projects = [
    { ...project("outside", "/elsewhere"), title: "personal" },
    ...spaces.filter((s) => s.id !== "personal--project" && s.id !== "other").map((s) =>
      ({ ...project(`p-${s.id}`, s.path), archivedAt: s.id === "archive" ? "2026-07-01" : null })),
  ];
  const entries = new Map<string, unknown>([
    ["p-custom", { enabled: true, ...adapter, env: { OPTION: "custom" } }],
    ["p-disabled", { enabled: false, ...adapter }],
    ["p-configured", { enabled: true, ...adapter, env: {} }],
  ]);
  using t3 = fakeT3(({ name, arguments: args }) => {
    const id = String(args.projectId);
    switch (name) {
      case "t3_project_list":
        return args.cursor === 0 ? { projects: projects.slice(0, 1), nextCursor: 1 } : { projects: projects.slice(1), nextCursor: null };
      case "t3_project_create": {
        const result = project("new", String(args.workspaceRoot));
        projects.push(result);
        return result;
      }
      case "t3_project_read": return projects.find((p) => p.id === id);
      case "t3_mcp_server_update": entries.set(id, args.server); return { servers: { timeline: args.server } };
      case "t3_mcp_servers_read": return { servers: { timeline: entries.get(id) } };
      default: return new Error("unexpected");
    }
  });
  const changes = () => t3.calls.filter(({ name }) => name.endsWith("create") || name.endsWith("update"));
  const preview = await t3Projects(t3.connection, adapter, spaces);
  expect(preview.map((r) => r.status)).toEqual(["needs-mcp", "missing", "archived", "conflict", "conflict", "ready", "missing"]);
  expect(changes()).toEqual([]);
  const add = new Set(all);
  add.delete("other");
  const writes: string[] = [];
  const after = await t3Projects(t3.connection, { ...adapter, beforeWrite(id) { writes.push(id); } }, spaces, add);
  expect(after.map((r) => r.status)).toEqual(["ready", "ready", "archived", "conflict", "conflict", "ready", "missing"]);
  expect(await t3Projects(t3.connection, adapter, spaces, add)).toEqual(after);
  expect(t3.closed()).toBe(3);
  expect(writes).toEqual(["personal", "personal--project", "personal--project"]);
  const update = (projectId: string) => ({
    name: "t3_mcp_server_update", arguments: { projectId, name: "timeline", server: { enabled: true, ...adapter } },
  });
  expect(changes()).toEqual([
    update("p-personal"),
    { name: "t3_project_create", arguments: { title: "personal", workspaceRoot: spaces[1].path, createWorkspaceRootIfMissing: false } },
    update("new"),
  ]);
});

test("does not override an inherited Timeline server or grant access if folder verification fails", async () => {
  const space = spaces[0];
  const row = project("existing", space.path);
  let inherited: unknown = { enabled: false, ...adapter };
  using t3 = fakeT3(({ name, arguments: args }) => {
    if (name === "t3_project_list") return { projects: [row], nextCursor: null };
    if (name === "t3_project_read") return row;
    return { servers: args.projectId ? {} : { timeline: inherited } };
  });
  for (const selection of [new Set<string>(), all]) {
    expect(await t3Projects(t3.connection, adapter, [space, spaces[1]], selection)).toEqual([
      { id: space.id, status: "conflict" }, { id: spaces[1].id, status: "conflict" },
    ]);
  }
  expect(t3.calls.some(({ name }) => name.endsWith("create"))).toBe(false);
  inherited = undefined;
  const revoked = { ...adapter, beforeWrite() { throw new Error("Workspace no longer managed"); } };
  expect(await t3Projects(t3.connection, revoked, [space], all)).toEqual([{ id: space.id, status: "failed" }]);
  expect(t3.calls.some(({ name }) => name.endsWith("update"))).toBe(false);
});

test("a project moved or archived after listing does not receive Timeline, and a corrupt response cannot trigger writes", async () => {
  const rows = spaces.slice(0, 3).map((s) => project(s.id, s.path));
  using t3 = fakeT3(({ name, arguments: args }) => {
    if (name === "t3_project_list") return { projects: rows, nextCursor: null };
    if (name === "t3_project_read") return args.projectId === rows[0].id
      ? { ...rows[0], workspaceRoot: "/elsewhere" } : { ...rows[1], archivedAt: "2026-09-01" };
    return args.projectId === rows[2].id ? {} : { servers: {} };
  });
  const results = await t3Projects(t3.connection, adapter, spaces.slice(0, 3), all);
  expect(results.map((r) => r.status)).toEqual(["conflict", "archived", "failed"]);
  expect(t3.calls.some(({ name }) => name.endsWith("update"))).toBe(false);
});

test("rejects redirect, repeated cursor, expired grant and insufficient permission without returning response text", async () => {
  const cases = [
    [new Response(null, { status: 307, headers: { Location: "/untrusted" } }), "unavailable"],
    [{ projects: [], nextCursor: 0 }, "unavailable"],
    [new Response("sensitive", { status: 401 }), "unauthorized"],
    [new Error("capability_denied"), "permission"],
  ] as const;
  for (const [result, reason] of cases) {
    using t3 = fakeT3(() => result);
    await expect(t3Projects(t3.connection, adapter, spaces, all)).rejects.toMatchObject({ reason, message: reason });
    expect(t3.calls).toHaveLength(1);
  }
});

test("cancellation while reading stops subsequent writes", async () => {
  const controller = new AbortController();
  using t3 = fakeT3(() => {
    controller.abort();
    return { projects: [], nextCursor: null };
  });
  await expect(t3Projects(t3.connection, adapter, spaces, all, controller.signal)).rejects.toThrow("unavailable");
  expect(t3.calls.map(({ name }) => name)).toEqual(["t3_project_list"]);
});
