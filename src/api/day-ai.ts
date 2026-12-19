import { win32 } from "node:path";
import { dayIconKey, getCodingProjectIcons } from "../db/coding-projects";
import { deriveT3ProjectIcon, type T3ProjectIcon } from "../platforms/t3code/shared/project-icon";
import { hiddenEventExclusionClause } from "../db/events";
import type { QueryExecutor } from "../db/pool";
import { conversationSourceAccountKey, type TimelineEvent } from "../db/schema";
import { CODING_AGENT_SOURCES, isConversationEventType } from "../shared/grouping";
import { projectId } from "../workspaces/context";

type DayEvent = TimelineEvent & {
  ai_project?: string;
  t3_project_icon?: T3ProjectIcon;
  t3_project_key?: number;
  ai_child?: boolean;
  claude_project_id?: string;
};

async function claudeProjects(db: QueryExecutor) {
  const rows = await db.query<{ source_account: string; source_id: string; name: string }>(`
    SELECT source_account, source_id, title AS name FROM events e
    WHERE source = 'claude' AND type = 'claude:project' AND source_id GLOB 'project:?*'
      AND source_account <> '' AND trim(title) <> '' AND source_deleted_observed_at IS NULL
      AND ${hiddenEventExclusionClause("e")}
  `);
  return rows.map(row => ({ id: projectId(row.source_account, row.source_id), name: row.name }));
}

export async function claudeProjectOptions(db: QueryExecutor) {
  const projects = await claudeProjects(db);
  projects.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  let ordinal = 0;
  return projects.map(({ id, name }, index) => {
    ordinal = projects[index - 1]?.name === name ? ordinal + 1 : 1;
    const duplicate = ordinal > 1 || projects[index + 1]?.name === name;
    return { id, name: duplicate ? `${name} (${ordinal})` : name };
  });
}

function claudeProjectTag(event: TimelineEvent) {
  if (!event.tags) return;
  let tags: unknown;
  try {
    tags = JSON.parse(event.tags);
  } catch {
    return;
  }
  if (!Array.isArray(tags) || !tags.every(tag => typeof tag === "string")) return;
  const links = tags.filter(tag => tag.startsWith("project:"));
  if (links.length === 1) return links[0];
}

async function addClaudeProjects(db: QueryExecutor, threads: DayEvent[][]) {
  if (!threads.length) return;
  const projects = new Map((await claudeProjects(db)).map(p => [p.id, p.name]));
  for (const thread of threads) {
    const account = thread[0].source_account;
    const tag = claudeProjectTag(thread[0]);
    if (!account || !tag || !thread.every(event => claudeProjectTag(event) === tag)) continue;
    const id = projectId(account, tag);
    const name = projects.get(id);
    if (!name) continue;
    for (const event of thread) {
      event.ai_project = name;
      event.claude_project_id = id;
    }
  }
}

// Imported Windows working directories can survive the SQL's '/' split.
function displayProjectName(project: string) {
  return win32.isAbsolute(project) || project.includes("\\") || project.startsWith("~/")
    ? win32.basename(project) : project;
}

async function addCodingProjects(db: QueryExecutor, threads: DayEvent[][]) {
  if (!threads.length) return;
  // T3 repeats the lineage in each message. Inspect one row per thread in
  // the worker, keeping large raw transcripts out of the day response.
  const wanted = threads.map(([event]) => [event.id, conversationSourceAccountKey(event.source_account)]);
  const rows = await db.query<{ idx: number; project: string | null; child: number | null }>(`
    SELECT w.key AS idx, CASE WHEN p.id IS NOT NULL THEN c.project END AS project,
      CASE WHEN e.source = 't3code' THEN
        e.conversation_id GLOB 'thread:delegated-task:*' OR
        CASE WHEN json_valid(e.raw_data) THEN
          json_extract(e.raw_data, '$.parent_thread_id') <> ''
          OR nullif(json_extract(e.raw_data, '$.root_thread_id'), '') <> e.conversation_id
          OR json_extract(e.raw_data, '$.thread_relationship') IN ('subagent', 'fork')
        END
      END AS child
    FROM json_each(?) w CROSS JOIN events e ON e.id = w.value ->> 0
    LEFT JOIN coding_agent_conversations c ON c.source = e.source
      AND c.source_account_key = w.value ->> 1 AND c.conversation_id = e.conversation_id
    LEFT JOIN events p ON p.id = c.project_event_id AND p.source_deleted_observed_at IS NULL
      AND ${hiddenEventExclusionClause("p")}
  `, JSON.stringify(wanted));
  // Resolve icons before shortening paths. Only the day-local index needs to reach the browser.
  const projects = new Map<string, number>();
  for (const { idx, project } of rows) {
    if (project && threads[idx][0].source === "t3code" && !projects.has(project)) projects.set(project, projects.size);
  }
  const icons = await getCodingProjectIcons(db, [...projects.keys()]);
  for (const { idx, project, child } of rows) {
    const name = project && displayProjectName(project);
    const first = threads[idx][0];
    const icon = project && first.source === "t3code"
      ? icons[dayIconKey(conversationSourceAccountKey(first.source_account), project)] ??
        (name !== project ? deriveT3ProjectIcon(project) : undefined)
      : undefined;
    for (const event of threads[idx]) {
      if (name && project && !event.source_deleted_observed_at) {
        event.ai_project = name;
        if (event.source === "t3code") {
          if (name !== project) event.t3_project_key = projects.get(project);
          if (icon) event.t3_project_icon = icon;
        }
      }
      if (child) event.ai_child = true;
    }
  }
}

const dayAiSources = new Set<string>([...CODING_AGENT_SOURCES, "claude"]);

export async function addDayAiMetadata(db: QueryExecutor, events: DayEvent[]) {
  const threads = new Map<string, DayEvent[]>();
  for (const event of events) {
    if (!dayAiSources.has(event.source)) continue;
    if (event.source === "claude" && event.source_deleted_observed_at) continue;
    if (!event.conversation_id || !isConversationEventType(event.type)) continue;
    const key = JSON.stringify([event.source, event.source_account, event.conversation_id]);
    const thread = threads.get(key);
    if (thread) thread.push(event);
    else threads.set(key, [event]);
  }
  const groups = [...threads.values()];
  await Promise.all([
    addCodingProjects(db, groups.filter(([event]) => event.source !== "claude")),
    addClaudeProjects(db, groups.filter(([event]) => event.source === "claude")),
  ]);
}
