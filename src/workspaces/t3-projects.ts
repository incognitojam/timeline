import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import type { T3Workspace } from "../shared/t3-integration";
import { T3ConnectionError, withT3, type T3Call } from "./t3-client";

type Status = Exclude<T3Workspace["status"], "unknown"> | "failed";
type Adapter = { command: string; args: string[]; beforeWrite?: (id: string) => void };
type Workspace = { id: string; title: string; path: string };

export const project = z.object({
  title: z.string(), projectIcon: z.unknown().optional(),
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

export async function listT3Projects(call: T3Call) {
  const projects = new Map<string, z.infer<typeof project>>();
  for (let cursor = 0; ; ) {
    const { projects: rows, nextCursor } = page.parse(await call("t3_project_list", { cursor, limit: 100 }));
    for (const row of rows) projects.set(row.id, row);
    if (nextCursor === null) return projects.values();
    if (nextCursor <= cursor) throw new T3ConnectionError("unavailable");
    cursor = nextCursor;
  }
}

// Only the workspace publisher supplies paths and commands. The UI selects IDs.
export async function t3Projects(
  connection: { url: string; token: string }, adapter: Adapter, workspaces: readonly Workspace[],
  add: ReadonlySet<string> = new Set(), signal?: AbortSignal,
): Promise<{ id: string; status: Status }[]> {
  return withT3(connection, signal, async (call, deadline) => {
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

    const projects = new Map<string, z.infer<typeof project>>();
    for (const row of await listT3Projects(call)) {
      const previous = projects.get(row.workspaceRoot);
      if (previous && previous.id !== row.id) throw new T3ConnectionError("unavailable");
      projects.set(row.workspaceRoot, row);
    }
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
  });
}
