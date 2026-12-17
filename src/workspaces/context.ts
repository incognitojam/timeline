import { hiddenEventExclusionClause } from "../db/events";
import { type liveMemoryIndex, projectScope } from "../db/memory-notes";
import type { Database } from "../db/sqlite";
import { credentialRules } from "../lib/credential-patterns";
import { listedNotes, renderMemoryIndex, renderMemoryNote } from "../mcp/memory";
import { projectSchema } from "../platforms/claude/projects";
import { digest } from "./files";

export interface Workspace {
  id: string;
  title: string;
  folder: string;
  owner: string;
  files: Map<string, string>;
}

export function clean(text: string): string {
  if (/-----BEGIN [^-]*PRIVATE KEY/i.test(text)) return "[private key omitted]";
  let result = text.replace(/\b(?:Bearer|Basic)\s+[\w./+=~-]{8,}/gi, "[redacted]")
    .replace(/\b[\w-]*(?:password|secret|api[_-]?key|token|authorization|cookie)\b["']?\s*[:=][^\r\n]*/gi, "[redacted]")
    .replace(/(\b\w+:\/\/)[^\s/]+:[^\s/]+@/g, "$1[redacted]@");
  for (const rule of credentialRules) result = result.replace(rule.pattern, "[redacted]");
  return result.replaceAll("\0", "");
}

function slug(name: string) {
  try {
    return projectScope(name);
  } catch {
    return null;
  }
}

export function projectId(account: string, tag: string) {
  return digest("claude", account, tag);
}

// The initial key remains bound to the same Claude account and UUID across
// renames, even while a project is absent from the current export.
function projectFolder(key: string) {
  return key === "personal" ? "personal--project" : key;
}

export function projectRows(db: Database) {
  return db.query<{ source_account: string; source_id: string; raw_data: string; visible: number }, []>(`
    SELECT source_account, source_id, raw_data, (source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")}) AS visible
    FROM events e WHERE source = 'claude' AND type = 'claude:project' AND source_id IS NOT NULL AND json_valid(raw_data) ORDER BY id
  `).all();
}

export function workspaces(
  rows: ReturnType<typeof projectRows>, memory: ReturnType<typeof liveMemoryIndex>, hidden: Set<number>, existing: Map<string, string>,
) {
  const result = new Map<string, Workspace>();
  const bound = new Map([...existing].map(([folder, id]) => [id, folder.split("--")[0]]));
  const available = new Map(memory.projects.map((project) => [project.key, project]));

  function add(id: string, key: string, title: string, prompt?: string | null, share = true) {
    const personal = id === "personal";
    const folder = personal ? "personal" : projectFolder(key);
    if (result.has(folder)) throw new Error("Workspace collision");
    const project = available.get(key);
    available.delete(key);
    const account = share && (project?.useAccountMemory ?? true);
    const { notes } = listedNotes([...(project?.notes ?? []), ...(account ? memory.account : [])], hidden);
    const files = new Map<string, string>();
    const display = clean(title).replace(/\s+/g, " ").trim() || folder;
    files.set("PROJECT.md", [
      `# ${display}`,
      personal ? "Save account memory without a project argument." : `Use project \`${key}\` for Timeline memory.`,
      account ? "" : "Do not use account notes here.",
      prompt?.trim() ? `\n## User's project instructions\n\n${clean(prompt)}` : "",
    ].join("\n").trimEnd());
    for (const note of notes) {
      if (slug(note.name) !== note.name) continue;
      files.set(`memory/${note.project ? "project" : "account"}/${note.name}.md`, clean(renderMemoryNote(note)));
    }
    files.set("memory/INDEX.md", clean(renderMemoryIndex(notes, key, account)));
    // A Memory folder keeps its Claude binding when its project is hidden
    // or retired, but only active projects can supply Claude conversations.
    const owner = id === digest("memory", key) ? existing.get(folder) ?? id : id;
    const workspace = { id, title: display, folder, owner, files };
    result.set(folder, workspace);
    return workspace;
  }

  add("personal", "", "Personal chat");
  const projects = rows.map((row) => {
    const data = projectSchema.safeParse(JSON.parse(row.raw_data));
    if (!data.success || row.source_id !== `project:${data.data.uuid}`) return null;
    const project = data.data;
    return { ...row, project, key: slug(clean(project.name)), id: projectId(row.source_account, row.source_id) };
  });
  for (const item of projects) {
    if (!item?.visible || !item.source_account) continue;
    const { project, id } = item;
    const fallback = `claude-${id}`;
    const key = bound.get(id) ?? item.key ?? fallback;
    const owner = existing.get(projectFolder(key));
    const taken = owner && owner !== id && owner !== digest("memory", key);
    const ambiguous = !bound.has(id) && projects.some((p) => p && p.id !== id && p.key === key);
    const scope = taken || ambiguous ? fallback : key;
    const workspace = add(id, scope, project.name || "Claude project", project.prompt_template, scope !== fallback);
    for (const doc of project.docs) {
      if (!doc.content?.trim()) continue;
      workspace.files.set(`docs/${digest(doc.uuid)}.md`, clean(`# ${doc.filename || "Project document"}\n\n${doc.content}`));
    }
  }
  for (const key of available.keys()) {
    if (slug(key) === key) add(digest("memory", key), key, key);
  }
  return result;
}
