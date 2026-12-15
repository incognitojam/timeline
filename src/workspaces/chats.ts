import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { conversationTypeClause } from "../db/conversation-types";
import type { Database } from "../db/sqlite";
import { projectCandidates } from "../platforms/claude/projects";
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

export function addChats(db: Database, { roots, chats }: ReturnType<typeof chatHeads>, spaces: Map<string, Workspace>, hidden: string[], projectIds: Set<string>) {
  const watched: number[] = [];
  const paths = new Map<string, string>();
  for (const root of roots) for (const { folder, id } of spaces.values()) paths.set(join(root, folder), id);
  const indexes = new Map([...spaces.values()].map(({ id, files }) => [id, { files, lines: ["# Chats", ""] }]));
  const raw = "(CASE WHEN json_valid(raw_data) THEN raw_data END)";
  const messages = db.query<Message, [string, string, string, string]>(`
    SELECT id, type, timestamp, content, tags,
      EXISTS (SELECT 1 FROM event_people ep
              WHERE ep.event_id = e.id AND ep.person IN (SELECT value FROM json_each(?))) AS hidden,
      CASE WHEN source = 'claude' AND instr(raw_data, 'path_segments') > 0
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
    const id = scope(chat, chat, paths);
    if (!id || (id === "personal" && personal >= personalLimit)) continue;
    const index = indexes.get(id);
    if (!index) continue;
    const rows = messages.all(people, chat.source, chat.account, chat.conversation_id);
    for (const row of rows) watched.push(row.id);
    if (rows.some((row) => row.hidden || row.deleted || scope(chat, row, paths) !== id)) continue;
    // Conflicting Claude memory paths produce no tag during import. Do not
    // mistake those chats for ungrouped personal conversations.
    if (id === "personal" && rows.some((row) => {
      if (!row.blocks) return false;
      const content: unknown = JSON.parse(row.blocks);
      return Array.isArray(content) && projectCandidates([{ content }], projectIds).size > 0;
    })) continue;
    const turns = rows.filter((row) => row.content?.trim() &&
      (chat.source !== "t3code" || typeof row.message === "string") &&
      (row.type === `${chat.source}:message:user` || row.type === `${chat.source}:message:assistant`));
    if (!turns.length) continue;
    if (id === "personal") personal++;
    const path = `${chat.source}-${digest(chat.source, chat.account, chat.conversation_id)}.md`;
    const ref = `${chat.source} · ${line(chat.conversation_id)}`;
    const title = line(chat.title) || "Untitled";
    const summary = rows.reverse().find((row) => typeof row.summary === "string" && row.summary.trim())?.summary;
    const excerpt = line(summary || turns[0].content || "").slice(0, 300);
    index.lines.push(`- ${chat.last_message.slice(0, 10)} [${title.replace(/[\[\]]/g, "")}](${path}) · ${ref} — ${excerpt}`);
    const text = turns.map((row) =>
      `## ${row.type.endsWith(":user") ? "User" : "Assistant"} · ${row.timestamp}\n\n${clean(row.content ?? "")}`);
    index.files.set(`chats/${path}`, [`# ${title}`, ref, ...text].join("\n\n"));
  }
  for (const { files, lines } of indexes.values()) files.set("chats/INDEX.md", lines.join("\n"));
  return JSON.stringify(watched);
}
