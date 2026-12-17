import { dirname, join } from "node:path";
import { liveMemoryIndex } from "../db/memory-notes";
import { Database } from "../db/sqlite";
import type { LocalWorkGate } from "../jobs/local-work";
import { addChats, chatHeads, storedDocumentChats } from "./chats";
import { projectRows, type Workspace, workspaces } from "./context";
import { digest, existingFolders, publish } from "./files";

// Summary triggers do not cover edits to message text, tags or deletion
// markers. Probe only the rows behind the last selection, by primary key.
function messageChanges(db: Database, ids: string) {
  return digest(JSON.stringify(db.query(`
    SELECT e.id, e.tags, e.people, e.source_deleted_observed_at, t.seq,
      (SELECT max(v.id) FROM event_versions v WHERE v.event_id = e.id) AS version,
      CASE WHEN e.source = 't3code' AND json_valid(e.raw_data)
        THEN json_extract(e.raw_data, '$.workspace_root', '$.thread_deleted', '$.sender_thread_id', '$.message_id') END AS routing
    FROM events e LEFT JOIN event_text_changes t ON t.event_id = e.id
    WHERE e.id IN (SELECT value FROM json_each(?))
  `).all(ids)));
}

class PublicationError extends Error {}

export type PublishedWorkspace = Pick<Workspace, "owner" | "folder" | "title">;
type PublishList = (spaces: PublishedWorkspace[]) => void;

export function workspaceRefresh(db: Database, app: Database, root: string, published?: PublishList) {
  let last: string | undefined;
  let chatSignature: string | undefined;
  let watched = "[]";
  let stored: Set<string> | undefined;
  let edits: string | undefined;
  return () => {
    const memory = app.transaction(() => liveMemoryIndex(app))();
    const snapshot = db.transaction(() => {
      const hidden = db.query<{ id: number; person: string | null }, []>(`
        SELECT c.id, i.platform || ':' || i.platform_id AS person
        FROM contacts c LEFT JOIN identities i ON i.contact_id = c.id WHERE c.hidden = 1
        ORDER BY c.id, i.id
      `).all();
      const heads = chatHeads(db, root);
      const projects = projectRows(db);
      const chatInputs = digest(JSON.stringify([hidden, heads.chats, projects, memory.projects.map((p) => p.key)]));
      const signature = digest(chatInputs, JSON.stringify(memory));
      const refreshChats = chatSignature !== chatInputs || edits !== messageChanges(db, watched);
      if (!refreshChats && last === signature) return;
      const existing = existingFolders(root);
      const spaces = workspaces(projects, memory, new Set(hidden.map((row) => row.id)), existing);
      if (refreshChats) {
        const ids = new Map<string, Set<string>>();
        for (const row of projects) {
          if (!row.source_id.startsWith("project:")) continue;
          const account = ids.get(row.source_account) ?? new Set<string>();
          account.add(row.source_id.slice("project:".length));
          ids.set(row.source_account, account);
        }
        if (ids.size) stored ??= storedDocumentChats(db);
        watched = addChats(db, heads, spaces, hidden.flatMap(({ person }) => person ? [person] : []), ids, stored ?? new Set());
        edits = messageChanges(db, watched);
      }
      return { signature, spaces, existing, refreshChats, chatInputs };
    })();
    if (!snapshot) return false;
    const { signature, spaces, existing, chatInputs, refreshChats } = snapshot;
    let failed = 0;
    const active = Array.from(spaces.values(), ({ owner, folder, title }) => ({ owner, folder, title }));
    for (const [name, id] of existing) {
      if (!spaces.has(name)) spaces.set(name, { id, owner: id, folder: name, title: name, files: new Map() });
    }
    last = undefined;
    chatSignature = undefined;
    for (const { folder, owner, files } of spaces.values()) {
      try {
        publish(root, folder, owner, files, refreshChats || !files.size);
      } catch {
        failed++;
      }
    }
    if (failed) throw new PublicationError(`Failed to refresh ${failed} workspace(s)`);
    published?.(active);
    last = signature;
    chatSignature = chatInputs;
    return true;
  };
}

export function startWorkspaces(path: string, app: Database, gate: LocalWorkGate, published: PublishList) {
  const stop = new AbortController();
  let db: Database | undefined;
  let refresh: ReturnType<typeof workspaceRefresh> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let versions = "";
  const tick = async () => {
    let delay = 10_000;
    try {
      await gate.run(() => {
        if (!db) {
          db = new Database(path, { readonly: true });
          db.exec("PRAGMA busy_timeout = 5000");
        }
        refresh ??= workspaceRefresh(db, app, join(dirname(path), "workspaces"), published);
        const current = JSON.stringify([db.query("PRAGMA data_version").get(), app.query("PRAGMA data_version").get()]);
        if (current !== versions) refresh();
        versions = current;
      }, stop.signal);
    } catch (error) {
      refresh = undefined;
      versions = "";
      published([]);
      const code = (error as NodeJS.ErrnoException).code;
      delay = 60_000;
      const reason = error instanceof PublicationError ? error.message
        : code && /^[A-Z_]+$/.test(code) ? code : "workspace unavailable";
      if (!stop.signal.aborted) console.error(`[Worker] Workspace refresh failed (${reason}), will retry`);
    }
    if (!stop.signal.aborted) timer = setTimeout(tick, delay);
  };
  timer = setTimeout(tick, 0);
  return {
    stop() {
      stop.abort();
      clearTimeout(timer);
      db?.close();
    },
  };
}
