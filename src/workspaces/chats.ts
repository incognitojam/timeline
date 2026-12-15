import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { conversationTypeClause } from "../db/conversation-types";
import type { Database } from "../db/sqlite";
import { memoryDocumentKey, projectCandidates } from "../platforms/claude/projects";
import { clean, projectId, type Workspace } from "./context";
import { digest } from "./files";

const personalLimit = 100;

interface Chat {
  source: "claude" | "chatgpt" | "t3code";
  account: string;
  conversation_id: string;
  title: string;
  last_message: string;
  tags: string | null;
  workspace: string | null;
}

interface Message {
  id: number;
  type: string;
  timestamp: string;
  content: string | null;
  tags: string | null;
  hidden: number;
  summary: string | null;
  workspace: string | null;
  message: string | null;
  deleted: number;
  blocks: string | null;
}

function scope(chat: Chat, row: Chat | Message, paths: Map<string, string>) {
  if (chat.source === "t3code") return typeof row.workspace === "string" ? paths.get(row.workspace.replace(/\/+$/, "")) : undefined;
  let tags: unknown;
  try {
    tags = JSON.parse(row.tags ?? "[]");
  } catch {
    return;
  }
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) return;
  const projects = tags.filter((tag) => tag.startsWith("project:"));
  if (!projects.length) return tags.includes("project-link:inferred-memory-path") ? undefined : "personal";
  if (projects.length === 1 && chat.source === "claude") return projectId(chat.account, projects[0]);
}

const line = (value: string) => clean(value).replace(/\s+/g, " ").trim();

export function chatHeads(db: Database, root: string) {
  // Resolve only the trusted service data directory, never a path from an event.
  const roots = new Set([root, join(realpathSync(dirname(root)), basename(root))]);
  // Read one representative per conversation. Verify the scope of every row
  // before publishing, including those with no plain text.
  const chats = db.query<Chat, []>(`
    SELECT c.source, c.source_account AS account, c.conversation_id, c.title, c.last_message, c.message_count, c.latest_title_event_id, c.updated_at, e.tags, e.source_deleted_observed_at,
           CASE WHEN c.source = 't3code' AND json_valid(e.raw_data) THEN json_extract(e.raw_data, '$.workspace_root') END AS workspace
    FROM conversation_summaries c JOIN events e ON e.id = c.latest_title_event_id
    WHERE c.source IN ('claude', 'chatgpt', 't3code') AND c.last_message IS NOT NULL
    ORDER BY c.last_message DESC, c.latest_title_event_id DESC
  `).all().filter((chat) => chat.source !== "t3code" || (typeof chat.workspace === "string" && roots.has(dirname(chat.workspace))));
  return { roots, chats };
}

// Older imports lack project tags for memory documents. Find these once per
// worker so older project chats can bypass the personal history limit. New
// imports reconcile tags across the entire account.
export function storedDocumentChats(db: Database) {
  const rows = db.query<{ account: string; conversation_id: string }, [string]>(`
    SELECT DISTINCT source_account AS account, conversation_id FROM events
    WHERE source = 'claude' AND type = 'claude:message:assistant'
      AND conversation_id IS NOT NULL AND (tags IS NULL OR instr(tags, 'project:') = 0)
      AND instr(raw_data, ?) > 0 AND instr(raw_data, '/projects/') > 0
  `).all(memoryDocumentKey);
  return new Set(rows.map(row => JSON.stringify([row.account, row.conversation_id])));
}

function claudeScope(account: string, tagged: string, rows: Message[], projectIds = new Set<string>()) {
  const blocks = rows.flatMap(row => {
    const content: unknown = row.blocks && JSON.parse(row.blocks);
    return Array.isArray(content) ? [{ content, assistant: row.type === "claude:message:assistant" }] : [];
  });
  const { matches, fromDocument } = projectCandidates(blocks, projectIds);
  if (matches.size > 1) return;
  const [match] = matches;
  if (!match) return tagged;
  if (!projectIds.has(match)) return;
  const inferred = projectId(account, "project:" + match);
  if (tagged === inferred || (tagged === "personal" && fromDocument)) return inferred;
}

function writeChat(index: { files: Workspace["files"]; lines: string[] }, chat: Chat, rows: Message[]) {
  const turns = rows.filter((row) => row.content?.trim() &&
    (chat.source !== "t3code" || typeof row.message === "string") &&
    (row.type === `${chat.source}:message:user` || row.type === `${chat.source}:message:assistant`));
  if (!turns.length) return false;
  const path = `${chat.source}-${digest(chat.source, chat.account, chat.conversation_id)}.md`;
  const ref = `${chat.source} · ${line(chat.conversation_id)}`;
  const title = line(chat.title) || "Untitled";
  const summary = rows.reverse().find((row) => typeof row.summary === "string" && row.summary.trim())?.summary;
  const excerpt = line(summary || turns[0].content || "").slice(0, 300);
  index.lines.push(`- ${chat.last_message.slice(0, 10)} [${title.replace(/[\[\]]/g, "")}](${path}) · ${ref} — ${excerpt}`);
  const text = turns.map((row) =>
    `## ${row.type.endsWith(":user") ? "User" : "Assistant"} · ${row.timestamp}\n\n${clean(row.content ?? "")}`);
  index.files.set(`chats/${path}`, [`# ${title}`, ref, ...text].join("\n\n"));
  return true;
}

export function addChats(db: Database, { roots, chats }: ReturnType<typeof chatHeads>, spaces: Map<string, Workspace>, hidden: string[], projectIds: Map<string, Set<string>>, stored: Set<string>) {
  const watched: number[] = [];
  const paths = new Map<string, string>();
  for (const root of roots) for (const { folder, id } of spaces.values()) paths.set(join(root, folder), id);
  const indexes = new Map([...spaces.values()].map(({ id, files }) => [id, { files, lines: ["# Chats", ""] }]));
  const raw = "(CASE WHEN json_valid(raw_data) THEN raw_data END)";
  const messages = db.query<Message, [string, string, string, string]>(`
    SELECT id, type, timestamp, content, tags,
      EXISTS (SELECT 1 FROM event_people ep
              WHERE ep.event_id = e.id AND ep.person IN (SELECT value FROM json_each(?))) AS hidden,
      CASE WHEN source = 'claude' AND (instr(raw_data, 'path_segments') > 0 OR instr(raw_data, '${memoryDocumentKey}') > 0)
        THEN coalesce(${raw} -> '$.original_content', ${raw} -> '$.content') END AS blocks,
      CASE WHEN source = 'claude' THEN json_extract(${raw}, '$.conversation_summary') END AS summary,
      CASE WHEN source = 't3code' THEN json_extract(${raw}, '$.workspace_root') END AS workspace,
      CASE WHEN source = 't3code' AND json_extract(${raw}, '$.sender_thread_id') IS NULL
        THEN json_extract(${raw}, '$.message_id') END AS message,
      NOT json_valid(raw_data) OR source_deleted_observed_at IS NOT NULL OR
        (source = 't3code' AND json_extract(${raw}, '$.thread_deleted') IS TRUE) AS deleted
    FROM events e
    WHERE source = ? AND source_account = ? AND conversation_id = ? AND ${conversationTypeClause()}
    ORDER BY timestamp, id
  `);
  const people = JSON.stringify(hidden);
  let personal = 0;
  for (const chat of chats) {
    const tagged = scope(chat, chat, paths);
    if (!tagged || !indexes.has(tagged)) continue;
    if (tagged === "personal" && personal >= personalLimit &&
        !(chat.source === "claude" && stored.has(JSON.stringify([chat.account, chat.conversation_id])))) continue;
    const rows = messages.all(people, chat.source, chat.account, chat.conversation_id);
    const id = chat.source === "claude" ? claudeScope(chat.account, tagged, rows, projectIds.get(chat.account)) : tagged;
    if (id === "personal" && personal >= personalLimit) continue;
    for (const row of rows) watched.push(row.id);
    if (!id || rows.some((row) => row.hidden || row.deleted || scope(chat, row, paths) !== tagged)) continue;
    const index = indexes.get(id);
    if (!index) continue;
    if (writeChat(index, chat, rows) && id === "personal") personal++;
  }
  for (const { files, lines } of indexes.values()) files.set("chats/INDEX.md", lines.join("\n"));
  return JSON.stringify(watched);
}
