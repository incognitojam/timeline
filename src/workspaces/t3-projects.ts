import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { PRODUCT_VERSION } from "../product-version";
import { isLocalT3McpUrl, type T3Workspace } from "../shared/t3-integration";

export class T3ConnectionError extends Error {
  constructor(readonly reason: "unauthorized" | "permission" | "unavailable") {
    super(reason);
  }
}

type Status = Exclude<T3Workspace["status"], "unknown"> | "failed";
type Adapter = { command: string; args: string[]; beforeWrite?: (id: string) => void };
type Workspace = { id: string; title: string; path: string };

const project = z.object({
  id: z.string().min(1), workspaceRoot: z.string().min(1), archivedAt: z.string().nullish(), deletedAt: z.null(),
});
const page = z.object({ projects: z.array(project), nextCursor: z.int().nonnegative().nullable() });
const servers = z.object({ servers: z.object({ timeline: z.unknown().optional() }) });
const stdio = z.strictObject({
  enabled: z.literal(true), command: z.string(), args: z.array(z.string()), env: z.strictObject({}).optional(),
});

function status(entry: unknown, adapter: Adapter): Status {
  if (entry === undefined) return "needs-mcp";
  const parsed = stdio.safeParse(entry);
  return parsed.success && parsed.data.command === adapter.command && JSON.stringify(parsed.data.args) === JSON.stringify(adapter.args)
    ? "ready" : "conflict";
}

// Only the workspace publisher supplies paths and commands. The UI selects IDs.
export async function t3Projects(
  connection: { url: string; token: string }, adapter: Adapter, workspaces: readonly Workspace[],
  add: ReadonlySet<string> = new Set(), signal?: AbortSignal,
): Promise<{ id: string; status: Status }[]> {
  if (!isLocalT3McpUrl(connection.url)) throw new T3ConnectionError("unavailable");
  const timeout = AbortSignal.timeout(25_000);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const client = new Client({ name: "timeline", version: PRODUCT_VERSION });
  const endpoint = new URL(connection.url);
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
    fetch(url, init) {
      if (String(url) !== endpoint.href) throw new T3ConnectionError("unavailable");
      return fetch(url, {
        ...init, redirect: "error", signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
      });
    },
  });

  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await client.callTool({ name, arguments: args }, undefined, { signal: deadline });
    // T3 sends declared tool failures as JSON text. Never propagate server messages or settings.
    const first = Array.isArray(result.content) ? result.content[0] : undefined;
    const value: unknown = result.structuredContent ?? (first?.type === "text" ? JSON.parse(first.text) : undefined);
    if (typeof value === "object" && value && "code" in value && value.code === "capability_denied") {
      throw new T3ConnectionError("permission");
    }
    if (result.isError) throw new Error("T3 tool failed");
    return value;
  }

  async function reconcile(workspace: Workspace, existing: z.infer<typeof project> | undefined, inherited: unknown): Promise<Status> {
    const selected = add.has(workspace.id);
    let match = existing;
    if (!match) {
      if (status(inherited, adapter) === "conflict") return "conflict";
      if (!selected) return "missing";
      deadline.throwIfAborted();
      adapter.beforeWrite?.(workspace.id);
      match = project.parse(await call("t3_project_create", {
        workspaceRoot: workspace.path, title: workspace.title, createWorkspaceRootIfMissing: false,
      }));
    }
    if (match.workspaceRoot !== workspace.path) return "conflict";
    if (match.archivedAt) return "archived";
    const projectId = match.id;
    const local = servers.parse(await call("t3_mcp_servers_read", { projectId })).servers.timeline;
    const current = status(local === undefined ? inherited : local, adapter);
    if (!selected || current !== "needs-mcp") return current;

    // Listing pages can shift and a project can move while the selection is being processed.
    const fresh = project.parse(await call("t3_project_read", { projectId }));
    if (fresh.id !== projectId || fresh.workspaceRoot !== workspace.path) return "conflict";
    if (fresh.archivedAt) return "archived";
    deadline.throwIfAborted();
    adapter.beforeWrite?.(workspace.id);
    const updated = servers.parse(await call("t3_mcp_server_update", {
      projectId, name: "timeline", server: { enabled: true, command: adapter.command, args: adapter.args },
    }));
    return status(updated.servers.timeline, adapter) === "ready" ? "ready" : "failed";
  }

  async function listProjects() {
    const projects = new Map<string, z.infer<typeof project>>();
    for (let cursor = 0; ; ) {
      const { projects: rows, nextCursor } = page.parse(await call("t3_project_list", { cursor, limit: 100 }));
      for (const row of rows) {
        const previous = projects.get(row.workspaceRoot);
        if (previous && previous.id !== row.id) throw new T3ConnectionError("unavailable");
        projects.set(row.workspaceRoot, row);
      }
      if (nextCursor === null) break;
      if (nextCursor <= cursor) throw new T3ConnectionError("unavailable");
      cursor = nextCursor;
    }
    return projects;
  }

  try {
    await client.connect(transport, { signal: deadline });
    const projects = await listProjects();
    const inherited = servers.parse(await call("t3_mcp_servers_read", {})).servers.timeline;
    const results = [];
    for (const workspace of workspaces) {
      deadline.throwIfAborted();
      try {
        results.push({ id: workspace.id, status: await reconcile(workspace, projects.get(workspace.path), inherited) });
      } catch (error) {
        if (error instanceof T3ConnectionError || error instanceof StreamableHTTPError || deadline.aborted) throw error;
        results.push({ id: workspace.id, status: "failed" as const });
      }
    }
    return results;
  } catch (error) {
    if (error instanceof T3ConnectionError) throw error;
    if (error instanceof StreamableHTTPError && error.code === 401) throw new T3ConnectionError("unauthorized");
    if (error instanceof StreamableHTTPError && error.code === 403) throw new T3ConnectionError("permission");
    throw new T3ConnectionError("unavailable");
  } finally {
    await transport.terminateSession().catch(() => undefined);
    await client.close();
  }
}
