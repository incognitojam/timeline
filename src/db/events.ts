import { CODING_AGENT_SOURCES_SQL } from "./coding-agent-conversations";
import { conversationTypeClause } from "./conversation-types";
import { convertLegacyEmoji } from "./emoji";
import type { QueryExecutor } from "./pool";
import type { TimelineEvent } from "./schema";

/**
 * Transform an event to convert legacy emoji in text fields
 */
export function transformEvent(event: TimelineEvent): TimelineEvent {
  return {
    ...event,
    title: convertLegacyEmoji(event.title),
    content: convertLegacyEmoji(event.content),
  };
}

/**
 * Transform an array of events
 */
export function transformEvents(events: TimelineEvent[]): TimelineEvent[] {
  return events.map(transformEvent);
}

export interface SearchOptions {
  query?: string;
  source?: string;
  type?: string;
  startDate?: string;
  endDate?: string;
  chat?: string;  // Filter by conversation/chat title (case-insensitive LIKE match)
  limit?: number;
  cursor?: string;  // Format: "timestamp_id" for pagination
  includeHiddenContacts?: boolean;  // Hidden contacts are excluded unless explicitly included
  sort?: 'asc' | 'desc';  // Explicit sort order (overrides default behavior)
  excludeSources?: string[];  // Exact source names to omit from results
}

function addSourceExclusion(
  conditions: string[],
  params: (string | number)[],
  excludeSources: string[] | undefined
): void {
  if (!excludeSources || excludeSources.length === 0) return;
  conditions.push(`e.source NOT IN (${excludeSources.map(() => "?").join(", ")})`);
  params.push(...excludeSources);
}

/** Comma-separated sources, and types matched as prefixes. */
export function addSourceAndTypeFilters(
  conditions: string[],
  params: (string | number)[],
  source: string | undefined,
  type: string | undefined,
): void {
  const sources = source?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  if (sources.length > 0) {
    conditions.push(sources.length === 1 ? "e.source = ?" : `e.source IN (${sources.map(() => "?").join(", ")})`);
    params.push(...sources);
  }
  const types = type?.split(",").map((t) => t.trim()).filter(Boolean) ?? [];
  if (types.length > 0) {
    conditions.push(types.length === 1 ? "e.type LIKE ?" : `(${types.map(() => "e.type LIKE ?").join(" OR ")})`);
    params.push(...types.map((t) => `${t}%`));
  }
}

const HIDDEN_CLAUSE_TTL_MS = 30_000;

/**
 * Build SQL clause to exclude events involving hidden contacts
 * using the event_people table (much faster than json_each for full-table scans).
 * Returns empty string if no hidden contacts exist.
 * Cached with 30s TTL to avoid repeated COUNT queries.
 */
let hiddenContactsCache: { anyHidden: boolean; expires: number } | null = null;

export async function hasHiddenContacts(db: QueryExecutor): Promise<boolean> {
  const now = Date.now();
  if (hiddenContactsCache && hiddenContactsCache.expires > now) {
    return hiddenContactsCache.anyHidden;
  }

  const hiddenCount = await db.get<{ count: number }>(
    "SELECT COUNT(*) as count FROM contacts WHERE hidden = 1"
  );
  const anyHidden = (hiddenCount?.count ?? 0) > 0;
  hiddenContactsCache = { anyHidden, expires: now + HIDDEN_CLAUSE_TTL_MS };
  return anyHidden;
}

const filedContacts = `
  SELECT ep.event_id, c.id AS contact_id
  FROM contacts c CROSS JOIN identities i CROSS JOIN event_people ep
  WHERE c.hidden = 1 AND i.contact_id = c.id AND ep.person = i.platform || ':' || i.platform_id
  UNION ALL
  SELECT ep.event_id, c.id FROM contacts c CROSS JOIN event_people ep
  WHERE c.hidden = 1 AND ep.person = 'contact:' || c.id || ':recording'`;

/** All hidden ids for aggregate queries, counting each event only once. */
export function hiddenEventIdsSubquery(): string {
  return `SELECT event_id FROM (${filedContacts}) UNION SELECT event_id FROM hidden_recording_contacts`;
}

// Probe the overlap index only for recordings in the result, never for other sources.
export function hiddenEventExclusionClause(tableAlias: string, exceptBound = false, lookup: "all" | "per-event" = "all"): string {
  const except = exceptBound ? "AND contact_id NOT IN (SELECT value FROM json_each(?))" : "";
  const visible = lookup === "per-event"
    ? `NOT EXISTS (SELECT 1 FROM (${filedContacts}) WHERE event_id = ${tableAlias}.id ${except})`
    : `${tableAlias}.id NOT IN (SELECT event_id FROM (${filedContacts}) WHERE 1=1 ${except})`;
  return `
    ${visible}
    AND (${tableAlias}.source != 'call-recordings' OR NOT EXISTS (
      SELECT 1 FROM hidden_recording_contacts WHERE event_id = ${tableAlias}.id ${except}
    ))
  `;
}

/** Which of these events are filed under a hidden contact. */
export async function hiddenEventIdsAmong(db: QueryExecutor, ids: readonly number[]): Promise<Set<number>> {
  if (ids.length === 0 || !(await hasHiddenContacts(db))) return new Set();
  const rows = await db.query<{ event_id: number }>(
    // One JSON array, not a placeholder per id: a page can check hundreds.
    `SELECT e.id AS event_id FROM events e WHERE e.id IN (SELECT value FROM json_each(?))
       AND NOT (${hiddenEventExclusionClause("e")})`,
    JSON.stringify(ids),
  );
  return new Set(rows.map((row) => row.event_id));
}

export async function buildHiddenEventClause(db: QueryExecutor, tableAlias: string = "e"): Promise<string> {
  return await hasHiddenContacts(db) ? ` AND ${hiddenEventExclusionClause(tableAlias)}` : "";
}

/** The hidden contacts an event is filed under. */
export async function hiddenContactsOfEvent(db: QueryExecutor, eventId: number): Promise<number[]> {
  if (!(await hasHiddenContacts(db))) return [];
  const rows = await db.query<{ id: number }>(`
    SELECT DISTINCT contact_id AS id FROM (${filedContacts}) WHERE event_id = ?
  `, eventId);
  return rows.map((row) => row.id);
}

/**
 * Invalidate the hidden-contact cache.
 * Call when contacts are hidden/unhidden.
 */
export function invalidateHiddenClauseCaches(): void {
  hiddenContactsCache = null;
}

const NULL_TIMESTAMP_CURSOR = "__null";

interface Cursor {
  timestamp: string;
  id: number;
}

interface NullableTimestampCursor {
  timestamp: string | null;
  id: number;
}

/** A request to read on: the events before a cursor, or after it. */
export interface CursorPage {
  cursor: string;
  direction: "before" | "after";
}

/** Parse a timestamp/id cursor. */
export function parseCursor(cursor: string): Cursor | null;
/** Parse a timestamp/id cursor, including the null-timestamp sentinel. */
export function parseCursor(cursor: string, options: { allowNullTimestamp: true }): NullableTimestampCursor | null;
export function parseCursor(
  cursor: string,
  options?: { allowNullTimestamp: true },
): NullableTimestampCursor | null {
  const match = cursor.match(/^(.+)_(\d+)$/);
  if (!match) return null;
  const id = Number(match[2]);
  if (!Number.isSafeInteger(id)) return null;
  if (options?.allowNullTimestamp && match[1] === NULL_TIMESTAMP_CURSOR) {
    return { timestamp: null, id };
  }
  return { timestamp: match[1], id };
}

/**
 * Continue after `cursor` in a `ORDER BY <timestamp> <order>, <id> <order>`
 * listing, including the untimed rows SQLite sorts first ascending and last
 * descending. A cursor that does not parse adds nothing.
 */
export function addCursorCondition(
  conditions: string[],
  params: (string | number)[],
  cursor: string,
  sortOrder: "ASC" | "DESC",
  timestamp: string,
  id: string,
): void {
  const parsed = parseCursor(cursor, { allowNullTimestamp: true });
  if (!parsed) return;
  const op = sortOrder === "DESC" ? "<" : ">";
  if (parsed.timestamp === null) {
    conditions.push(sortOrder === "DESC"
      ? `(${timestamp} IS NULL AND ${id} < ?)`
      : `((${timestamp} IS NULL AND ${id} > ?) OR ${timestamp} IS NOT NULL)`);
    params.push(parsed.id);
    return;
  }
  const untimed = sortOrder === "DESC" ? ` OR ${timestamp} IS NULL` : "";
  conditions.push(`(${timestamp} ${op} ? OR (${timestamp} = ? AND ${id} ${op} ?)${untimed})`);
  params.push(parsed.timestamp, parsed.timestamp, parsed.id);
}

/** Create a cursor from an event. */
export function createCursor(event: TimelineEvent): string | null;
/** Create a cursor that can represent a null timestamp with the shared sentinel. */
export function createCursor(cursor: NullableTimestampCursor, options: { allowNullTimestamp: true }): string;
export function createCursor(
  cursor: NullableTimestampCursor,
  options?: { allowNullTimestamp: true },
): string | null {
  if (cursor.timestamp === null) {
    return options?.allowNullTimestamp ? `${NULL_TIMESTAMP_CURSOR}_${cursor.id}` : null;
  }
  return `${cursor.timestamp}_${cursor.id}`;
}

// Split as the unicode61 tokenizer does, so each token is one indexed word:
// events_fts_stemmed has no positions to match a multi-word phrase.
const FTS_TOKEN = /[\p{L}\p{N}]+/gu;

function ftsTokens(text: string): string[] {
  return text.match(FTS_TOKEN) ?? [];
}

function ftsPhrase(tokens: string[]): string {
  return `"${tokens.join(" ").replace(/"/g, '""')}"`;
}

/**
 * Terms a search must match, split by the index that answers them. Plain
 * words match stemmed (`run` finds "running"); `word*` matches words starting
 * with it; `"quoted words"` match as written, with any punctuation in them
 * checked literally because FTS ignores it.
 */
interface TextMatch {
  stemmed: string[];
  exact: string[];
  literals: string[];
}

/** Terms every result matches, and one TextMatch per `-word` none may match. */
interface TextSearch {
  include: TextMatch;
  exclude: TextMatch[];
}

function emptyTextMatch(): TextMatch {
  return { stemmed: [], exact: [], literals: [] };
}

function isEmptyTextMatch(match: TextMatch): boolean {
  return match.stemmed.length === 0 && match.exact.length === 0 && match.literals.length === 0;
}

function addQuotedTerms(match: TextMatch, quoted: string): void {
  const tokens = ftsTokens(quoted);
  if (tokens.length > 0) match.exact.push(ftsPhrase(tokens));
  const phrase = quoted.trim();
  if (phrase && /[^\p{L}\p{N}\s]/u.test(phrase)) match.literals.push(phrase);
}

function addWordTerms(match: TextMatch, chunk: string): void {
  const tokens = ftsTokens(chunk);
  const last = tokens.pop();
  if (last === undefined) return;
  for (const token of tokens) match.stemmed.push(ftsPhrase([token]));
  if (chunk.endsWith("*")) {
    match.exact.push(`${ftsPhrase([last])}*`);
  } else {
    match.stemmed.push(ftsPhrase([last]));
  }
}

function parseTextSearch(query: string): TextSearch {
  const search: TextSearch = { include: emptyTextMatch(), exclude: [] };
  const trimmed = query.trim();
  // A whole query in single quotes is an exact phrase, like double quotes.
  const normalized = trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")
    ? `"${trimmed.slice(1, -1)}"`
    : trimmed;

  // A quote left open while typing runs to the end of the query. A leading
  // "-" excludes the word or quote; one inside a word ("board-games") doesn't.
  for (const match of normalized.matchAll(/(-?)"([^"]*)"?|[^\s"]+/g)) {
    const quoted = match[2];
    const excluded = quoted === undefined ? match[0].startsWith("-") : match[1] === "-";
    const target = excluded ? emptyTextMatch() : search.include;
    if (quoted === undefined) {
      addWordTerms(target, match[0]);
    } else {
      addQuotedTerms(target, quoted);
    }
    if (excluded && !isEmptyTextMatch(target)) search.exclude.push(target);
  }
  return search;
}

export function hasPositiveSearchTerm(query: string) {
  return !isEmptyTextMatch(parseTextSearch(query).include);
}

function escapeLikePattern(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
}

function addExactLikeSearch(
  conditions: string[],
  params: (string | number)[],
  query: string,
  tableAlias: string,
): void {
  conditions.push(`(
    ${tableAlias}.title LIKE ? ESCAPE '\\' OR ${tableAlias}.title LIKE ? ESCAPE '\\' OR ${tableAlias}.title LIKE ? ESCAPE '\\' OR
    ${tableAlias}.content LIKE ? ESCAPE '\\' OR ${tableAlias}.content LIKE ? ESCAPE '\\' OR ${tableAlias}.content LIKE ? ESCAPE '\\'
  )`);
  const escaped = escapeLikePattern(query);
  params.push(
    `${escaped}%`,      // start of title
    `% ${escaped}%`,    // after space in title
    `%\n${escaped}%`,   // after newline in title
    `${escaped}%`,      // start of content
    `% ${escaped}%`,    // after space in content
    `%\n${escaped}%`    // after newline in content
  );
}

function addTextMatch(
  conditions: string[],
  params: (string | number)[],
  match: TextMatch,
  tableAlias: string,
): void {
  if (match.stemmed.length > 0) {
    conditions.push(`${tableAlias}.id IN (SELECT rowid FROM events_fts_stemmed WHERE events_fts_stemmed MATCH ?)`);
    params.push(match.stemmed.join(" "));
  }
  if (match.exact.length > 0) {
    conditions.push(`${tableAlias}.id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)`);
    params.push(match.exact.join(" "));
  }
  for (const literal of match.literals) {
    addExactLikeSearch(conditions, params, literal, tableAlias);
  }
}

export function addTextSearch(
  conditions: string[],
  params: (string | number)[],
  query: string,
  tableAlias = "e",
): void {
  const search = parseTextSearch(query);
  addTextMatch(conditions, params, search.include, tableAlias);

  for (const excluded of search.exclude) {
    const excludedConditions: string[] = [];
    addTextMatch(excludedConditions, params, excluded, tableAlias);
    // LIKE on NULL title and content is NULL, which NOT would leave NULL.
    conditions.push(`NOT COALESCE((${excludedConditions.join(" AND ")}), 0)`);
  }

  if (isEmptyTextMatch(search.include) && search.exclude.length === 0) {
    // Symbols FTS can't index, such as "+", fall back to a literal match.
    const literal = query.replace(/"/g, "").trim();
    if (literal.length > 0) {
      addExactLikeSearch(conditions, params, literal, tableAlias);
    } else {
      conditions.push("0 = 1");
    }
  }
}

export interface SourceStats {
  source: string;
  type: string;
  count: number;
}

export interface SummaryStats {
  source: string;
  type: string;
  count: number;
  sample_titles: string[];
  /** For message types, breakdown by conversation */
  conversations?: { name: string; count: number }[];
}

/** searchTimeline's filters (not its cursor) as `e.` conditions and their params. */
function searchConditions(
  options: Pick<SearchOptions, "query" | "source" | "type" | "startDate" | "endDate" | "chat" | "excludeSources">,
): { conditions: string[]; params: (string | number)[] } {
  const { query, source, type, startDate, endDate, chat, excludeSources } = options;
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (query) {
    addTextSearch(conditions, params, query);
  }

  addSourceAndTypeFilters(conditions, params, source, type);

  addSourceExclusion(conditions, params, excludeSources);

  if (startDate) {
    conditions.push(`e.timestamp >= ?`);
    params.push(startDate);
  }

  if (endDate) {
    conditions.push(`e.timestamp <= ?`);
    // If endDate is just a date (YYYY-MM-DD), compare to end of day
    if (endDate.length === 10) {
      params.push(endDate + "T23:59:59.999Z");
    } else {
      params.push(endDate);
    }
  }

  if (chat) {
    // Only match conversational events (messages + phone) with matching title
    conditions.push(`e.title LIKE ? AND (e.type LIKE '%message%' OR e.source = 'phone')`);
    params.push(`%${chat}%`);
  }

  return { conditions, params };
}

export interface EventGroup {
  source: string;
  /** Null for a group of events outside any conversation, which are grouped by type. */
  conversation_id: string | null;
  type: string;
  /** The title of the group's newest hit: for a conversation, its name. */
  title: string | null;
  hits: number;
  first: string | null;
  last: string | null;
  /** The group's newest hit. */
  example_id: number;
  /** Groups and hits across every group, not only those returned. */
  groups: number;
  total_hits: number;
}

/**
 * Group the events matching `where` by conversation, or by source and type
 * (across accounts) for events outside one: most hits first, up to `limit` groups.
 */
export async function groupEvents(
  db: QueryExecutor,
  where: string,
  params: (string | number)[],
  limit: number,
): Promise<EventGroup[]> {
  const groups = await db.query<Omit<EventGroup, "title">>(`
    SELECT e.source, e.conversation_id, e.type,
      count(*) AS hits, min(e.timestamp) AS first, max(e.timestamp) AS last,
      CAST(substr(max(coalesce(e.timestamp, '') || printf(' %019d', e.id)), -19) AS INTEGER) AS example_id,
      count(*) OVER () AS groups, sum(count(*)) OVER () AS total_hits
    FROM events e
    WHERE ${where}
    GROUP BY e.source, e.conversation_id IS NULL, coalesce(e.conversation_id, e.type), iif(e.conversation_id IS NULL, NULL, e.source_account)
    ORDER BY hits DESC, last DESC
    LIMIT ?
  `, ...params, limit);
  if (groups.length === 0) return [];
  const titles = new Map((await db.query<{ id: number; title: string | null }>(
    `SELECT id, title FROM events WHERE id IN (${groups.map(() => "?").join(", ")})`,
    ...groups.map((g) => g.example_id),
  )).map((row) => [row.id, row.title]));
  return groups.map((g) => ({ ...g, title: titles.get(g.example_id) ?? null }));
}

/** searchTimeline's matches (ignoring limit, cursor and sort), grouped by groupEvents. */
export async function searchTimelineGroups(
  db: QueryExecutor,
  options: SearchOptions,
  limit: number,
): Promise<EventGroup[]> {
  const { conditions, params } = searchConditions(options);
  const hiddenClause = options.includeHiddenContacts ? "" : await buildHiddenEventClause(db, "e");
  return groupEvents(db, `1=1 ${conditions.map((c) => `AND ${c}`).join(" ")} ${hiddenClause}`, params, limit);
}

/**
 * Full-text search across events
 */
export async function searchTimeline(db: QueryExecutor, options: SearchOptions): Promise<TimelineEvent[]> {
  const { startDate, endDate, limit = 50, cursor, includeHiddenContacts = false, sort } = options;
  const { conditions, params } = searchConditions(options);

  // Use explicit sort if provided, otherwise: ASC for date range (chronological), DESC otherwise (recent first)
  const sortOrder = sort === 'asc' ? "ASC" : sort === 'desc' ? "DESC" : (startDate || endDate) ? "ASC" : "DESC";

  // Cursor-based pagination
  if (cursor) addCursorCondition(conditions, params, cursor, sortOrder, "e.timestamp", "e.id");

  const whereClause = conditions.length > 0 ? `AND ${conditions.join(" AND ")}` : "";
  const hiddenClause = includeHiddenContacts ? "" : await buildHiddenEventClause(db, "e");

  const sql = `
    SELECT * FROM events e
    WHERE 1=1
    ${whereClause}
    ${hiddenClause}
    ORDER BY e.timestamp ${sortOrder}, e.id ${sortOrder}
    LIMIT ?
  `;
  params.push(limit);

  return transformEvents(await db.query<TimelineEvent>(sql, ...params));
}

/**
 * Get events within a time range
 */
export async function getEvents(
  db: QueryExecutor,
  options: { date?: string; startDate?: string; endDate?: string; source?: string; type?: string; limit?: number; cursor?: string; includeHiddenContacts?: boolean; excludeSources?: string[] }
): Promise<TimelineEvent[]> {
  const { date, startDate, endDate, source, type, limit = 100, cursor, includeHiddenContacts = false, excludeSources } = options;

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (date) {
    // Single date: use range query for index efficiency (date() function prevents index use)
    conditions.push(`timestamp >= ? AND timestamp < ?`);
    params.push(date + "T00:00:00", date + "T24:00:00");
  } else {
    if (startDate) {
      conditions.push(`timestamp >= ?`);
      params.push(startDate);
    }
    if (endDate) {
      conditions.push(`timestamp <= ?`);
      // If endDate is just a date (YYYY-MM-DD), compare to end of day
      if (endDate.length === 10) {
        params.push(endDate + "T23:59:59.999Z");
      } else {
        params.push(endDate);
      }
    }
  }

  addSourceAndTypeFilters(conditions, params, source, type);

  addSourceExclusion(conditions, params, excludeSources);

  // ASC when browsing a specific date/range (chronological), DESC otherwise
  const sortOrder = (date || startDate || endDate) ? "ASC" : "DESC";

  const parsedCursor = cursor ? parseCursor(cursor) : null;
  if (parsedCursor) {
    const op = sortOrder === "DESC" ? "<" : ">";
    conditions.push(`(timestamp ${op} ? OR (timestamp = ? AND id ${op} ?))`);
    params.push(parsedCursor.timestamp, parsedCursor.timestamp, parsedCursor.id);
  }

  const whereClause = conditions.length > 0 ? `AND ${conditions.join(" AND ")}` : "";
  const hiddenClause = includeHiddenContacts ? "" : await buildHiddenEventClause(db, "e");

  const sql = `
    SELECT * FROM events e
    WHERE 1=1
    ${whereClause}
    ${hiddenClause}
    ORDER BY timestamp ${sortOrder}, id ${sortOrder}
    LIMIT ?
  `;
  params.push(limit);

  return transformEvents(await db.query<TimelineEvent>(sql, ...params));
}

/** Part of a time window, oldest first. */
export interface EventContext {
  events: TimelineEvent[];
  /** The index in `events` of the requested event, or of the one nearest the requested time. */
  center: number;
  /** Whether the window holds more events before, or after, these. */
  earlier: boolean;
  later: boolean;
}

/** The `n` events nearest the center: as many on each side, or more on one where the other runs out. */
export function nearestEvents({ events, center, earlier, later }: EventContext, n: number): EventContext {
  const start = Math.max(0, Math.min(center - Math.floor((n - 1) / 2), events.length - n));
  return {
    events: events.slice(start, start + n),
    center: center - start,
    earlier: earlier || start > 0,
    later: later || start + n < events.length,
  };
}

/** The index, in `earlier` then `later`, of the event nearest the time that divides them. */
function nearestIndex(earlier: TimelineEvent[], later: TimelineEvent[], time: number): number {
  const gap = (event: TimelineEvent | undefined) =>
    event?.timestamp ? Math.abs(Date.parse(event.timestamp) - time) : Infinity;
  return earlier.length > 0 && gap(earlier.at(-1)) <= gap(later[0]) ? earlier.length - 1 : earlier.length;
}

interface EventContextFilters {
  sources?: string[];
  excludeSources?: string[];
  /** Only this conversation's events. */
  conversation?: { source: string; sourceAccount: string; conversationId: string };
  /** Leave out events filed under a hidden contact, other than these contacts. */
  excludeHidden?: boolean;
  shownContactIds?: readonly number[];
}

/** What narrows a window besides its times: ` AND ...` for each filter, and their parameters. */
async function contextFilters(
  db: QueryExecutor,
  { sources = [], excludeSources = [], conversation, excludeHidden, shownContactIds = [] }: EventContextFilters,
): Promise<{ sql: string; params: (string | number)[] }> {
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (sources.length > 0) {
    conditions.push(`source IN (${sources.map(() => "?").join(", ")})`);
    params.push(...sources);
  }
  if (excludeSources.length > 0) {
    conditions.push(`source NOT IN (${excludeSources.map(() => "?").join(", ")})`);
    params.push(...excludeSources);
  }
  if (conversation) {
    // The type clause lets SQLite use the partial conversation index.
    conditions.push(`source = ? AND source_account = ? AND conversation_id = ? AND ${conversationTypeClause()}`);
    params.push(conversation.source, conversation.sourceAccount, conversation.conversationId);
  }
  if (excludeHidden && await hasHiddenContacts(db)) {
    // Per event: a page checks few rows, where listing every hidden event costs the same however few it needs.
    conditions.push(hiddenEventExclusionClause("events", shownContactIds.length > 0, "per-event"));
    if (shownContactIds.length > 0) params.push(JSON.stringify(shownContactIds), JSON.stringify(shownContactIds));
  }
  return { sql: conditions.map((condition) => ` AND ${condition}`).join(""), params };
}

/**
 * Get the events nearest a specific event or timestamp. The event itself is
 * always among them, whatever the window, filters and hidden contacts leave out.
 */
export async function getEventContext(
  db: QueryExecutor,
  options: EventContextFilters & {
    eventId?: number;
    timestamp?: string;
    hoursWindow?: number;
    limit?: number;
    /** Read on from a page's first or last event, instead of around the center. */
    page?: CursorPage;
  }
): Promise<EventContext> {
  const { eventId, timestamp, hoursWindow = 2, limit = 50, page } = options;

  const row = eventId && !timestamp
    ? await db.get<TimelineEvent>("SELECT * FROM events WHERE id = ?", eventId)
    : null;
  const centerTimestamp = timestamp ?? row?.timestamp;
  if (!centerTimestamp) {
    return { events: row && !page ? [transformEvent(row)] : [], center: 0, earlier: false, later: false };
  }

  // Compute the window in JS to avoid datetime() which prevents index use
  const center = new Date(centerTimestamp);
  const startTs = new Date(center.getTime() - hoursWindow * 60 * 60 * 1000).toISOString();
  const endTs = new Date(center.getTime() + hoursWindow * 60 * 60 * 1000).toISOString();
  // Google Health events are stored in local time with its offset, which sorts
  // as text away from their moment, so such an event is placed by its UTC time
  // and not read again. Any other keeps its place among events of the same time.
  const at = row && /(Z|[+-]00:?00)$/.test(centerTimestamp) ? centerTimestamp : center.toISOString();
  const anchor = row && { ...transformEvent(row), timestamp: at };
  const from = page ? parseCursor(page.cursor) : { timestamp: at, id: anchor?.id ?? 0 };
  if (!from) throw new Error(`Invalid cursor "${page?.cursor}"`);

  const filters = await contextFilters(db, options);
  if (anchor) {
    filters.sql += " AND id != ?";
    filters.params.push(anchor.id);
  }

  // Each side reads outwards from the center or cursor to the edge of the
  // window. A cursor from outside the window starts at the nearer edge.
  const before = async () => {
    const start = from.timestamp < endTs ? from : { timestamp: endTs, id: 0 };
    const rows = await db.query<TimelineEvent>(`
      SELECT * FROM events
      WHERE timestamp >= ? AND (timestamp, id) < (?, ?)${filters.sql}
      ORDER BY timestamp DESC, id DESC
      LIMIT ?
    `, startTs, start.timestamp, start.id, ...filters.params, limit + 1);
    return transformEvents(rows).reverse();
  };
  const after = async () => {
    const start = from.timestamp >= startTs ? from : { timestamp: startTs, id: 0 };
    return transformEvents(await db.query<TimelineEvent>(`
      SELECT * FROM events
      WHERE timestamp < ? AND (timestamp, id) > (?, ?)${filters.sql}
      ORDER BY timestamp, id
      LIMIT ?
    `, endTs, start.timestamp, start.id, ...filters.params, limit + 1));
  };
  const [earlier, later] = await Promise.all([
    page?.direction === "after" ? [] : before(),
    page?.direction === "before" ? [] : after(),
  ]);
  return nearestEvents({
    events: [...earlier, ...(anchor && !page ? [anchor] : []), ...later],
    center: anchor || page ? earlier.length : nearestIndex(earlier, later, center.getTime()),
    earlier: false,
    later: false,
  }, limit);
}

export interface DayContextResult {
  archiveEmpty?: boolean;
  date: string;  // YYYY-MM-DD
  centerTimestamp: string;
  events: TimelineEvent[];
  summary: {
    totalEvents: number;
    bySource: { source: string; count: number }[];
    byType: { type: string; count: number }[];
    timeRange: { earliest: string | null; latest: string | null };
  };
}

/**
 * Get all events for a day around a specific timestamp, with summary stats
 */
export async function getDayContext(
  db: QueryExecutor,
  options: { eventId?: number; timestamp?: string; date?: string; timelineView?: boolean }
): Promise<DayContextResult | null> {
  const { eventId, timestamp, date } = options;

  let targetDate = date;
  let centerTimestamp = timestamp;

  // Get timestamp from event if provided
  if (eventId && !timestamp) {
    const event = await db.get<{ timestamp: string }>(`SELECT timestamp FROM events WHERE id = ?`, eventId);
    if (!event?.timestamp) return null;
    centerTimestamp = event.timestamp;
  }

  // Extract date from timestamp if not provided
  if (!targetDate && centerTimestamp) {
    targetDate = centerTimestamp.slice(0, 10);  // YYYY-MM-DD
  }

  if (!targetDate) return null;
  if (!centerTimestamp) centerTimestamp = targetDate + "T12:00:00Z";

  // Use range queries for index efficiency (date() function prevents index use)
  const dayStart = targetDate + "T00:00:00";
  const dayEnd = targetDate + "T24:00:00";
  const hiddenClause = await buildHiddenEventClause(db, "e");

  // Coding sessions open their full messages separately. Skip the large raw
  // transcripts here, before they cross the worker boundary or the network.
  const columns = options.timelineView ? `
    id, source, source_id, source_account, type, timestamp, end_timestamp, duration_ms,
    title, content, latitude, longitude, location_name, people, tags,
    CASE WHEN source IN (${CODING_AGENT_SOURCES_SQL}) THEN '{}' ELSE raw_data END AS raw_data,
    imported_at, import_batch, conversation_id, source_deleted_observed_at
  ` : "*";
  const events = transformEvents(await db.query<TimelineEvent>(`
    SELECT ${columns} FROM events e
    WHERE e.timestamp >= ? AND e.timestamp < ?
    ${hiddenClause}
    ORDER BY e.timestamp ASC
  `, dayStart, dayEnd));

  // Compute summary stats from the already-fetched events (avoids 3 extra DB queries)
  const sourceCounts = new Map<string, number>();
  const typeCounts = new Map<string, number>();
  for (const event of events) {
    sourceCounts.set(event.source, (sourceCounts.get(event.source) || 0) + 1);
    typeCounts.set(event.type, (typeCounts.get(event.type) || 0) + 1);
  }

  const bySource = Array.from(sourceCounts, ([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count);
  const byType = Array.from(typeCounts, ([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count);
  const timeRange = {
    earliest: events.length > 0 ? events[0].timestamp : null,
    latest: events.length > 0 ? events[events.length - 1].timestamp : null,
  };

  return {
    date: targetDate,
    // An ordinary empty day (including hidden or undated history) isn't a new archive.
    archiveEmpty: options.timelineView && events.length === 0
      ? !(await db.get("SELECT 1 FROM events LIMIT 1"))
      : undefined,
    centerTimestamp,
    events,
    summary: {
      totalEvents: events.length,
      bySource,
      byType,
      timeRange,
    },
  };
}

/**
 * Get most recent events
 */
export async function getRecentEvents(
  db: QueryExecutor,
  options: {
    source?: string;
    type?: string;
    limit?: number;
    cursor?: string;
    includeHiddenContacts?: boolean;
    excludeSources?: string[];
  }
): Promise<TimelineEvent[]> {
  const { source, type, limit = 20, cursor, includeHiddenContacts = false, excludeSources } = options;

  const conditions: string[] = ["e.timestamp IS NOT NULL"];
  const params: (string | number)[] = [];

  addSourceAndTypeFilters(conditions, params, source, type);

  addSourceExclusion(conditions, params, excludeSources);

  // Cursor-based pagination (always DESC for recent)
  if (cursor) {
    const parsed = parseCursor(cursor);
    if (parsed) {
      conditions.push(`(e.timestamp < ? OR (e.timestamp = ? AND e.id < ?))`);
      params.push(parsed.timestamp, parsed.timestamp, parsed.id);
    }
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`;
  const hiddenClause = includeHiddenContacts ? "" : await buildHiddenEventClause(db, "e");

  const sql = `
    SELECT * FROM events e
    ${whereClause}
    ${hiddenClause}
    ORDER BY e.timestamp DESC, e.id DESC
    LIMIT ?
  `;
  params.push(limit);

  return transformEvents(await db.query<TimelineEvent>(sql, ...params));
}

/**
 * Hydrate full event rows from a list of event IDs, preserving the order the IDs
 * were given in (e.g. similarity order from vector search) rather than SQL row
 * order. Duplicate IDs collapse to their first occurrence. IDs with no matching
 * row are dropped and counted in `missingCount` — an index (e.g. embeddings) can
 * outlive the events it references. With `limit`, the cap is applied *after*
 * missing IDs are dropped, so callers still get up to `limit` real events even
 * when some candidates are stale.
 */
export async function hydrateEventsById(
  db: QueryExecutor,
  ids: Iterable<number>,
  options: { limit?: number } = {},
): Promise<{ events: TimelineEvent[]; missingCount: number }> {
  const orderedIds: number[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }

  if (orderedIds.length === 0) {
    return { events: [], missingCount: 0 };
  }

  const placeholders = orderedIds.map(() => "?").join(", ");
  const rows = await db.query<TimelineEvent>(
    `SELECT * FROM events WHERE id IN (${placeholders})`,
    ...orderedIds,
  );

  const byId = new Map(transformEvents(rows).map((event) => [event.id, event]));
  const hydrated = orderedIds
    .map((id) => byId.get(id))
    .filter((event): event is TimelineEvent => event !== undefined);

  return {
    events: options.limit === undefined ? hydrated : hydrated.slice(0, options.limit),
    missingCount: orderedIds.length - hydrated.length,
  };
}

/**
 * List all sources with event counts by type
 */
export async function listSources(
  db: QueryExecutor,
  options?: { includeHiddenContacts?: boolean }
): Promise<SourceStats[]> {
  const hiddenClause = options?.includeHiddenContacts
    ? ""
    : await buildHiddenEventClause(db, "e");

  const sql = `
    SELECT e.source as source, e.type as type, COUNT(*) as count
    FROM events e
    WHERE 1=1 ${hiddenClause}
    GROUP BY e.source, e.type
    ORDER BY e.source, count DESC
  `;

  return db.query<SourceStats>(sql);
}
