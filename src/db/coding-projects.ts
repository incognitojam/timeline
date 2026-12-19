import { hiddenEventExclusionClause } from "./events";
import type { QueryExecutor } from "./pool";
import { parseT3ProjectIcon, type T3ProjectIcon } from "../platforms/t3code/shared/project-icon";
import { notSupersededClause } from "./superseded-conversations";

export interface CodingProject {
  name: string;
  primaryLanguage: string | null;
  totalDuration: number;
  sessionCount: number;
  conversationCount: number;
  messageCount: number;
  aiSources: string[];
  firstActivity: string | null;
  lastActivity: string | null;
}

export interface ListCodingProjectsOptions {
  search?: string;
  limit?: number;
}

export interface CodingProjectConversation {
  source: string;
  sourceAccount: string | null;
  conversationId: string | null;
  title: string;
  messageCount: number;
  firstMessage: string | null;
  lastMessage: string | null;
  lastEventId: number;
}

export interface ListCodingProjectConversationsOptions {
  limit?: number;
  offset?: number;
}

const visibleProjectConversations = `
    FROM coding_agent_conversations cac
    JOIN conversation_summaries cs
      ON cs.source = cac.source
     AND cs.source_account_key = cac.source_account_key
     AND cs.conversation_id = cac.conversation_id
    WHERE ${notSupersededClause("cs")}`;

export async function getCodingProjectConversations(
  db: QueryExecutor,
  projectName: string,
  options: ListCodingProjectConversationsOptions = {}
): Promise<{ conversations: CodingProjectConversation[]; total: number }> {
  const { limit = 50, offset = 0 } = options;
  const project = `${visibleProjectConversations} AND cac.project = ?`;
  const [count, conversations] = await Promise.all([
    db.get<{ total: number }>(`SELECT COUNT(*) AS total ${project}`, projectName),
    db.query<CodingProjectConversation>(
      `SELECT cs.source, cs.source_account AS sourceAccount, cs.conversation_id AS conversationId,
              cs.title, cs.message_count AS messageCount, cs.first_message AS firstMessage,
              cs.last_message AS lastMessage, cs.latest_title_event_id AS lastEventId
       ${project}
       ORDER BY lastMessage DESC, cs.source, sourceAccount, conversationId
       LIMIT ? OFFSET ?`,
      projectName,
      limit,
      offset,
    ),
  ]);
  return { conversations, total: count?.total ?? 0 };
}

// Coding combines accounts by project name. Day cards keep each account separate.
export function dayIconKey(accountKey: string, project: string) {
  return JSON.stringify([accountKey, project]);
}

/** Read the latest visible T3 icon for each project. Omit projects without one. */
export async function getCodingProjectIcons(db: QueryExecutor, projects?: string[]): Promise<Record<string, T3ProjectIcon>> {
  if (projects?.length === 0) return {};
  const rows = await db.query<{ project: string; account: string; icon: string }>(`
    SELECT latest.project, latest.account, CASE WHEN json_valid(e.raw_data) THEN e.raw_data -> '$.project_icon' END AS icon
    FROM (
      SELECT
        cac.project, cac.source_account_key AS account,
        cs.latest_title_event_id AS event_id,
        ROW_NUMBER() OVER (
          PARTITION BY cac.project ${projects ? ", cac.source_account_key" : ""}
          ORDER BY cs.last_message DESC, cs.latest_title_event_id DESC
        ) AS recency
      ${visibleProjectConversations} AND cac.source = 't3code' AND cac.project IS NOT NULL
        ${projects ? "AND cac.project IN (SELECT value FROM json_each(?))" : ""}
        AND NOT EXISTS (
          SELECT 1 FROM events v WHERE v.id IN (cs.latest_title_event_id, cac.project_event_id)
            AND (v.source_deleted_observed_at IS NOT NULL OR NOT (${hiddenEventExclusionClause("v")}))
        )
    ) latest
    JOIN events e ON e.id = latest.event_id
    WHERE latest.recency = 1 AND icon IS NOT NULL
  `, ...(projects ? [JSON.stringify(projects)] : []));
  const icons: Record<string, T3ProjectIcon> = Object.create(null);
  for (const row of rows) {
    const icon = parseT3ProjectIcon(JSON.parse(row.icon));
    if (icon) icons[projects ? dayIconKey(row.account, row.project) : row.project] = icon;
  }
  return icons;
}

export function projectNameFromWorkspacePath(path: string | null): string | null {
  if (!path) return null;
  const conductorMatch = path.match(/\/conductor\/workspaces\/([^/]+)/);
  if (conductorMatch) return conductorMatch[1];
  const segments = path.split("/").filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : null;
}

interface AiAggregate {
  conversationCount: number;
  messageCount: number;
  firstActivity: string | null;
  lastActivity: string | null;
  sources: Set<string>;
}

function mergeAi(
  map: Map<string, AiAggregate>,
  name: string,
  source: string,
  row: { conversation_count: number; message_count: number; first_message: string | null; last_message: string | null },
) {
  let agg = map.get(name);
  if (!agg) {
    agg = {
      conversationCount: 0,
      messageCount: 0,
      firstActivity: null,
      lastActivity: null,
      sources: new Set<string>(),
    };
    map.set(name, agg);
  }
  agg.conversationCount += row.conversation_count;
  agg.messageCount += row.message_count;
  agg.sources.add(source);
  if (row.first_message && (!agg.firstActivity || row.first_message < agg.firstActivity)) {
    agg.firstActivity = row.first_message;
  }
  if (row.last_message && (!agg.lastActivity || row.last_message > agg.lastActivity)) {
    agg.lastActivity = row.last_message;
  }
}

/**
 * List all coding projects across WakaTime sessions and AI conversations
 * (conductor, t3code, claude-code, amp, opencode, codex). Projects that exist in only one
 * data source — typical for repos that pre-date WakaTime tracking, or that
 * are touched exclusively via AI assistants — still appear in the list.
 *
 * Sorted by last activity (descending) so recently-active projects surface
 * first regardless of which data source provided the activity.
 */
export async function getCodingProjects(
  db: QueryExecutor,
  options: ListCodingProjectsOptions = {},
): Promise<{ projects: CodingProject[] }> {
  const { search, limit = 200 } = options;

  // WakaTime sessions, grouped by extracted project name from title. A
  // project's primary language is the one with the most proportional duration
  // (heartbeats / total heartbeats * session duration), matching the byLanguage
  // aggregation.
  const wakaRows = await db.query<{
    name: string;
    primaryLanguage: string | null;
    totalDuration: number;
    sessionCount: number;
    firstActivity: string | null;
    lastActivity: string | null;
  }>(`
    WITH sessions AS (
      SELECT
        duration_ms,
        timestamp,
        raw_data,
        CASE
          WHEN INSTR(title, ' (') > 0 THEN SUBSTR(title, 1, INSTR(title, ' (') - 1)
          ELSE title
        END AS name
      FROM events
      WHERE source = 'wakatime' AND type = 'code:session' AND title IS NOT NULL
    ),
    language_weights AS (
      SELECT
        s.name,
        l.key AS language,
        SUM(
          CAST(l.value AS REAL)
          / (SELECT SUM(CAST(value AS REAL)) FROM json_each(json_extract(s.raw_data, '$.languages')))
          * COALESCE(s.duration_ms, 0)
        ) AS weight
      FROM sessions s, json_each(json_extract(s.raw_data, '$.languages')) l
      GROUP BY s.name, l.key
    ),
    primary_languages AS (
      SELECT name, language, MAX(weight) FROM language_weights GROUP BY name
    )
    SELECT
      s.name,
      p.language AS primaryLanguage,
      COALESCE(SUM(s.duration_ms), 0) AS totalDuration,
      COUNT(*) AS sessionCount,
      MIN(s.timestamp) AS firstActivity,
      MAX(s.timestamp) AS lastActivity
    FROM sessions s
    LEFT JOIN primary_languages p ON p.name = s.name
    WHERE s.name != ''
    GROUP BY s.name
  `);

  // Coding-agent conversations, from the maintained per-conversation tables so
  // listing never parses raw_data.
  const aiRows = await db.query<{
    name: string;
    source: string;
    conversation_count: number;
    message_count: number;
    first_message: string | null;
    last_message: string | null;
  }>(`
    SELECT
      cac.project AS name,
      cs.source,
      COUNT(*) AS conversation_count,
      SUM(cs.message_count) AS message_count,
      MIN(cs.first_message) AS first_message,
      MAX(cs.last_message) AS last_message
    ${visibleProjectConversations} AND cac.project IS NOT NULL
    GROUP BY cac.project, cs.source
  `);

  const ai = new Map<string, AiAggregate>();
  for (const row of aiRows) mergeAi(ai, row.name, row.source, row);

  // Merge WakaTime projects with AI aggregates, keyed by project name.
  const merged = new Map<string, CodingProject>();
  for (const row of wakaRows) {
    merged.set(row.name, {
      name: row.name,
      primaryLanguage: row.primaryLanguage,
      totalDuration: row.totalDuration,
      sessionCount: row.sessionCount,
      conversationCount: 0,
      messageCount: 0,
      aiSources: [],
      firstActivity: row.firstActivity,
      lastActivity: row.lastActivity,
    });
  }
  for (const [name, agg] of ai) {
    const existing = merged.get(name);
    const aiSources = Array.from(agg.sources).sort();
    if (existing) {
      existing.conversationCount = agg.conversationCount;
      existing.messageCount = agg.messageCount;
      existing.aiSources = aiSources;
      if (agg.firstActivity && (!existing.firstActivity || agg.firstActivity < existing.firstActivity)) {
        existing.firstActivity = agg.firstActivity;
      }
      if (agg.lastActivity && (!existing.lastActivity || agg.lastActivity > existing.lastActivity)) {
        existing.lastActivity = agg.lastActivity;
      }
    } else {
      merged.set(name, {
        name,
        primaryLanguage: null,
        totalDuration: 0,
        sessionCount: 0,
        conversationCount: agg.conversationCount,
        messageCount: agg.messageCount,
        aiSources,
        firstActivity: agg.firstActivity,
        lastActivity: agg.lastActivity,
      });
    }
  }

  let projects = Array.from(merged.values());

  if (search) {
    const q = search.toLowerCase();
    projects = projects.filter(
      (p) => p.name.toLowerCase().includes(q) || (p.primaryLanguage?.toLowerCase().includes(q) ?? false),
    );
  }

  // Sort by most recent activity (combined across WakaTime + AI), descending.
  projects.sort((a, b) => {
    if (a.lastActivity && b.lastActivity) return b.lastActivity.localeCompare(a.lastActivity);
    if (a.lastActivity) return -1;
    if (b.lastActivity) return 1;
    return a.name.localeCompare(b.name);
  });

  if (projects.length > limit) projects = projects.slice(0, limit);

  return { projects };
}
