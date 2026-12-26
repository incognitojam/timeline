import { join } from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { resolveEnvFilePath } from "../config";
import { setSecret } from "../config/secrets";
import { getAppStateDb } from "../db/app-state";
import { T3ConnectionError, getT3Connection, t3ConnectionStatus } from "../workspaces/t3-client";
import { t3AdapterPaths } from "../runtime-paths";
import { T3_AGENT_LABEL, T3_API, type T3Integration } from "../shared/t3-integration";
import { digest, workspaceOwner } from "../workspaces/files";
import type { PublishedWorkspace } from "../workspaces/refresh";
import { agentGrant, T3_AGENT_KEY } from "../workspaces/t3-grant";
import { t3Projects } from "../workspaces/t3-projects";
import { createMcpToken, listMcpTokens, mcpAccess, revokeMcpToken } from "./mcp-tokens";
import { createT3ConnectionRoutes, detectT3McpUrl, t3OwnerGuard } from "./t3-connection";

const selection = z.strictObject({ ids: z.array(z.string().regex(/^[a-f0-9]{24}$/)).min(1) });
const automation = z.strictObject({ enabled: z.boolean() });
const mcpRevoked = "Timeline MCP access needs restoring.";
const unavailable = "Couldn’t reach T3 Code. Open it on the Mac and try again.";

function problem(error: unknown) {
  if (error instanceof T3ConnectionError) {
    if (error.reason === "unauthorized") return "Reconnect T3 Code to manage projects.";
    if (error.reason === "permission") return "Reconnect T3 Code with Full access.";
    return unavailable;
  }
  return "Couldn’t set up all projects. Check Agent access and try again.";
}

// The baseline is captured when the owner opts in. A project removed in T3
// remains seen even if the workspace disappears and is later published again.
function baseline() {
  const row = getAppStateDb().query<{ value: string }, []>(
    "SELECT value FROM app_settings WHERE key = 't3-workspaces'",
  ).get();
  return row ? new Set(z.array(z.string()).parse(JSON.parse(row.value))) : undefined;
}

function remember(seen?: Set<string>) {
  const db = getAppStateDb();
  if (!seen) db.run("DELETE FROM app_settings WHERE key = 't3-workspaces'");
  else db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('t3-workspaces', ?)", [JSON.stringify([...seen])]);
}

function revoked() {
  const grant = agentGrant();
  return grant ? !mcpAccess(grant.token) : listMcpTokens().some(row => row.label === T3_AGENT_LABEL);
}

function enableAgent(port: number, restore = false) {
  const previous = agentGrant();
  if (previous && mcpAccess(previous.token)) {
    if (previous.port !== port) setSecret(T3_AGENT_KEY, JSON.stringify({ port, token: previous.token }));
    return;
  }
  if (previous && !restore) throw new Error(mcpRevoked);
  const { id, token } = createMcpToken({ label: T3_AGENT_LABEL, readOnly: false, tailnetOnly: true });
  try {
    setSecret(T3_AGENT_KEY, JSON.stringify({ port, token }));
  } catch (error) {
    revokeMcpToken(String(id));
    throw error;
  }
}

export function createT3Integration(projects = t3Projects, adapterPaths = t3AdapterPaths) {
  let published: (PublishedWorkspace & { id: string; path: string })[] = [];
  let root = "";
  let port: number;
  let writing: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    clearTimeout(retry);
    retry = undefined;
    writing?.abort();
  }

  function disable() {
    stop();
    remember();
  }

  async function reconcile(ids: Set<string>, signal: AbortSignal) {
    const connection = getT3Connection();
    if (!connection) throw new T3ConnectionError("unauthorized");
    const { command, script } = adapterPaths();
    const spaces = ids.size ? published.filter(space => ids.has(space.id)) : published;
    const adapter = {
      command,
      args: ["--no-env-file", "--no-install", script, resolveEnvFilePath()],
      beforeWrite(id: string) {
        signal.throwIfAborted();
        const space = spaces.find(item => item.id === id);
        if (!space || !ids.has(id) || !published.some(item => item.id === id && item.path === space.path) ||
          workspaceOwner(root, space.folder) !== space.owner) throw new Error("Workspace changed");
        enableAgent(port);
      },
    };
    return projects(connection, adapter, spaces, ids, signal);
  }

  async function add(ids: Set<string>, signal?: AbortSignal) {
    const controller = new AbortController();
    writing = controller;
    try {
      const results = await reconcile(ids, signal ? AbortSignal.any([controller.signal, signal]) : controller.signal);
      controller.signal.throwIfAborted();
      const seen = baseline();
      if (seen) {
        for (const { id, status } of results) if (status !== "failed") seen.add(id);
        remember(seen);
      }
      return results;
    } finally {
      writing = undefined;
    }
  }

  function schedule() {
    clearTimeout(retry);
    retry = undefined;
    if (published.length) retry = setTimeout(() => { retry = undefined; void automatic(); }, 60_000).unref();
  }

  async function automatic() {
    if (!published.length) return;
    try {
      const seen = baseline();
      if (!seen || !getT3Connection() || revoked()) return;
      const ids = new Set(published.map(space => space.id).filter(id => !seen.has(id)));
      if (!ids.size) return;
      if (writing || (await add(ids)).some(result => result.status === "failed")) schedule();
    } catch (error) {
      if (error instanceof T3ConnectionError && error.reason !== "unavailable") return;
      schedule();
    }
  }

  async function publish(directory: string, servicePort: number, spaces: PublishedWorkspace[]) {
    root = directory;
    port = servicePort;
    published = spaces.map(space => ({ ...space, id: digest(space.owner, space.folder), path: join(root, space.folder) }));
    if (!published.length) return stop();
    try {
      const grant = agentGrant();
      if (grant && grant.port !== port && mcpAccess(grant.token)) enableAgent(port);
    } catch {
      console.error("Could not update the T3 Code adapter. Check Timeline’s secrets file.");
      return;
    }
    if (!retry) await automatic();
  }

  const routes = new Hono()
    .route("/", createT3ConnectionRoutes(disable))
    .get(T3_API, t3OwnerGuard, async c => {
      const data: T3Integration = {
        connection: t3ConnectionStatus(),
        workspaces: published.map(({ id, folder, title }) => ({ id, folder, title, status: "unknown" })),
        automatic: !!baseline(),
        restoreAccess: revoked(),
      };
      if (!published.length) data.error = "Waiting for workspaces from the Timeline Mac app.";
      else if (data.connection.state === "connected") {
        try {
          const results = await reconcile(new Set(), c.req.raw.signal);
          const states = new Map(results.map(row => [row.id, row.status]));
          for (const row of data.workspaces) {
            const status = states.get(row.id);
            if (status && status !== "failed") row.status = status;
            else data.error = "Couldn’t check all projects. Try again.";
          }
        } catch (error) {
          data.error = problem(error);
          if (error instanceof T3ConnectionError && error.reason !== "unavailable") data.connection.state = "expired";
        }
      }
      if (data.connection.state !== "connected") {
        data.connection.detectedUrl = await detectT3McpUrl(c.req.raw.signal, data.connection.url);
      }
      return c.json(data);
    })
    .post(T3_API + "/add", t3OwnerGuard, bodyLimit({ maxSize: 64 * 1024 }), async c => {
      const input = selection.safeParse(await c.req.json().catch(() => null));
      if (!input.success || input.data.ids.some(id => !published.some(space => space.id === id))) {
        return c.json({ error: "Choose an available Timeline workspace." }, 400);
      }
      if (writing) return c.json({ error: "Project setup is already running." }, 409);
      if (revoked()) return c.json({ error: mcpRevoked }, 409);
      try {
        const results = await add(new Set(input.data.ids), c.req.raw.signal);
        if (results.some(result => result.status !== "ready")) {
          return c.json({ error: "Some projects couldn’t be set up. Review their status and try again." }, 409);
        }
        return c.json({ ok: true });
      } catch (error) {
        return c.json({ error: problem(error) }, 503);
      }
    })
    .post(T3_API + "/automatic", t3OwnerGuard, bodyLimit({ maxSize: 1024 }), async c => {
      const input = automation.safeParse(await c.req.json().catch(() => null));
      if (!input.success) return c.json({ error: "Choose whether to add new projects." }, 400);
      if (!input.data.enabled) disable();
      else {
        if (!published.length || !getT3Connection() || revoked()) return c.json({ error: "Connect T3 Code first." }, 409);
        if (!baseline()) remember(new Set(published.map(space => space.id)));
      }
      return c.json({ ok: true });
    })
    .post(T3_API + "/restore", t3OwnerGuard, c => {
      if (!published.length || !revoked()) return c.json({ error: "No access to restore." }, 409);
      try {
        enableAgent(port, true);
        void automatic();
        return c.json({ ok: true });
      } catch {
        return c.json({ error: `Couldn’t restore access. Check for an existing “${T3_AGENT_LABEL}” token in Agent access.` }, 409);
      }
    });
  return { routes, publish };
}

export const t3Integration = createT3Integration();
