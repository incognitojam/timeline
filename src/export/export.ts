import type { ContactWithStats } from "../db/contacts";
import { type ConversationAccount, conversationAccounts } from "../db/conversation-accounts";
import { conversationTypeClause } from "../db/conversation-types";
import { addCursorCondition, createCursor, type CursorPage, parseCursor } from "../db/events";
import type { QueryExecutor } from "../db/pool";
import { getAliasesForContact, listContacts } from "../db/queries";
import type { ContactAlias, TimelineEvent } from "../db/schema";
import { loadAttachmentDescriptionsForEvents } from "./attachment-descriptions";
import type { AccountNamer } from "../inbox/sources-store";
import { resolveRenderIdentities } from "./display-names";
import { renderEvents } from "./render";
import { loadReplyQuotesForEvents } from "./reply-quotes";
import { countTokens } from "./tokens";

export interface ExportRenderOptions {
  source?: string;
  limit?: number;
  compactAuthors: boolean;
  noSummaries: boolean;
  fullTimestamps: boolean;
  preferredDescriptionModels?: readonly string[];
  accountName?: AccountNamer;
}

export interface ContactExportParams {
  names: string[];
}

export interface ContactExportOptions extends ExportRenderOptions {
  all: boolean;
  groupSize: number;
  contextHours: number;
  contextMessages: number;
}

export interface RangeExportParams {
  startDate: string;
  endDate: string;
}

export interface ConversationExportParams {
  conversationId: string;
  startDate?: string;
  endDate?: string;
  /**
   * Only events before or after a cursor, in timestamp then id order: before
   * keeps the newest of them, after the oldest.
   */
  page?: CursorPage;
}

export interface ConversationExportOptions extends ExportRenderOptions {
  /** Return the newest limited slice while rendering it chronologically. */
  mostRecent?: boolean;
  /** Include the pre-limit event count in the typed result. */
  includeTotal?: boolean;
  /** Center the limited result around this event, unless date bounds are set. */
  aroundEventId?: number;
}

export interface SourceTokenBreakdown {
  source: string;
  eventCount: number;
  tokenCount: number;
}

interface RenderedExportResult {
  events: TimelineEvent[];
  text: string | null;
  tokenCount: number | null;
}

export interface RangeExportResult extends RenderedExportResult {
  startDate: string;
  endDate: string;
}

export interface ConversationExportResult extends RenderedExportResult {
  conversationId: string;
  /** The sources and accounts the conversation was read from. */
  accounts: ConversationAccount[];
  totalEventCount?: number;
}

export type ContactExportResult =
  | { kind: "not-found"; name: string; candidates: [] }
  | { kind: "ambiguous"; name: string; candidates: ContactWithStats[] }
  | {
      kind: "export";
      contact: ContactWithStats;
      aliases: ContactAlias[];
      aliasSources: string[];
      filtered: boolean;
      totalBeforeFilter: number;
      events: TimelineEvent[];
      text: string | null;
      tokenBreakdown: SourceTokenBreakdown[];
      tokenCount: number | null;
    };

/** Render events as an export transcript, loading the attachment descriptions, names and reply quotes it shows. */
export async function renderExportText(
  db: QueryExecutor,
  events: TimelineEvent[],
  options: ExportRenderOptions,
): Promise<string> {
  const attachmentDescriptions = await loadAttachmentDescriptionsForEvents(db, events, options.preferredDescriptionModels);
  const renderIdentities = await resolveRenderIdentities(db, events);
  const replyQuotes = await loadReplyQuotesForEvents(db, events, {
    discordUserResolver: renderIdentities.discordUserResolver,
  });
  return renderEvents(events, {
    compactAuthors: options.compactAuthors,
    noSummaries: options.noSummaries,
    fullTimestamps: options.fullTimestamps,
    dateHeaders: !options.fullTimestamps,
    attachmentDescriptions,
    replyQuotes,
    accountName: options.accountName,
    ...renderIdentities,
  });
}

/**
 * Get sender from people JSON array (first element)
 */
function getSender(people: string | null): string | null {
  if (!people) return null;
  try {
    const arr = JSON.parse(people);
    if (Array.isArray(arr) && arr.length > 0) {
      return arr[0];
    }
  } catch {}
  return null;
}

/**
 * Count unique people in a people JSON array
 */
function countPeople(people: string | null): number {
  if (!people) return 0;
  try {
    const arr = JSON.parse(people);
    if (Array.isArray(arr)) {
      return new Set(arr).size;
    }
  } catch {}
  return 0;
}

/**
 * Filter events from large groups to only include relevant participation context
 */
export function filterLargeGroups(
  events: TimelineEvent[],
  relevantAliases: Set<string>,
  options: { groupSize: number; contextHours: number; contextMessages: number }
): TimelineEvent[] {
  const { groupSize, contextHours, contextMessages } = options;
  const contextMs = contextHours * 60 * 60 * 1000;

  // Group events by conversation (source + title)
  const conversations = new Map<string, TimelineEvent[]>();
  for (const event of events) {
    const key = `${event.source}|${event.title || ""}`;
    let conv = conversations.get(key);
    if (!conv) {
      conv = [];
      conversations.set(key, conv);
    }
    conv.push(event);
  }

  const result: TimelineEvent[] = [];

  for (const [_key, convEvents] of conversations) {
    // Check if this is a large group by counting unique people across all messages
    const allPeople = new Set<string>();
    for (const event of convEvents) {
      if (event.people) {
        try {
          const arr = JSON.parse(event.people);
          if (Array.isArray(arr)) arr.forEach((p: string) => allPeople.add(p));
        } catch {}
      }
    }

    // If small group, keep all messages
    if (allPeople.size < groupSize) {
      result.push(...convEvents);
      continue;
    }

    // Large group: find anchor messages where a relevant person sent
    const anchors: { index: number; timestamp: number }[] = [];
    for (let i = 0; i < convEvents.length; i++) {
      const sender = getSender(convEvents[i].people);
      if (sender && relevantAliases.has(sender)) {
        const rawTs = convEvents[i].timestamp;
        const ts = rawTs ? new Date(rawTs).getTime() : 0;
        anchors.push({ index: i, timestamp: ts });
      }
    }

    // If no anchors, skip this conversation entirely
    if (anchors.length === 0) continue;

    // For each message, check if within context of any anchor
    for (let i = 0; i < convEvents.length; i++) {
      const event = convEvents[i];
      const eventTs = event.timestamp ? new Date(event.timestamp).getTime() : 0;

      const isRelevant = anchors.some((anchor) => {
        // Before anchor: only message context (what they're responding to)
        if (i < anchor.index) {
          return anchor.index - i <= contextMessages;
        }
        // After anchor: message OR time context (conversation continues)
        const withinMessages = i - anchor.index <= contextMessages;
        const withinTime = eventTs - anchor.timestamp <= contextMs;
        return withinMessages || withinTime;
      });

      if (isRelevant) {
        result.push(event);
      }
    }
  }

  return result;
}

export async function exportContact(
  db: QueryExecutor,
  { names }: ContactExportParams,
  options: ContactExportOptions,
): Promise<ContactExportResult> {
  // First name is the export target, all names are "relevant" for filtering
  const primaryName = names[0];
  const matches = await listContacts(db, { search: primaryName });
  if (matches.length === 0) {
    return { kind: "not-found", name: primaryName, candidates: [] };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous", name: primaryName, candidates: matches };
  }
  const contact = matches[0];
  const aliases = await getAliasesForContact(db, contact.id);

  // Collect aliases from the primary contact only for "relevant" filtering
  // (We only anchor on the contact's participation, not our own)
  const relevantAliases = new Set<string>();
  for (const a of aliases) {
    relevantAliases.add(a.alias);
  }

  // Get unique sources from primary contact's aliases
  const aliasSources = [...new Set(aliases.map((a) => a.source).filter((source): source is string => Boolean(source)))];

  // An alias matches a person, and the event's source when the alias has one.
  const aliasMatch = (person: string, source: string) => aliases
    .map((alias) => alias.source ? `(${person} = ? AND ${source} = ?)` : `${person} = ?`)
    .join(" OR ");
  const aliasParams = aliases.flatMap((alias) => alias.source ? [alias.alias, alias.source] : [alias.alias]);

  // event_people finds the events the contact is indexed on. Every other
  // message in those conversations that lists the contact is read from the
  // conversation itself, since a group message may index only its sender.
  // event_people.source is the event's source, so the source filter applies there.
  const sourceFilter = options.source ? " AND ep.source = ?" : "";
  let sql = `
    WITH direct AS (
      SELECT ep.event_id FROM event_people ep WHERE (${aliasMatch("ep.person", "ep.source")})${sourceFilter}
    ),
    conversations AS (
      SELECT DISTINCT e.source, e.source_account, e.conversation_id
      FROM direct JOIN events e ON e.id = direct.event_id
      WHERE e.conversation_id IS NOT NULL AND ${conversationTypeClause("e.")}
    )
    SELECT e.* FROM events e
    WHERE e.id IN (
      SELECT event_id FROM direct
      UNION
      SELECT m.id FROM conversations c
      JOIN events m ON m.source = c.source AND m.source_account IS c.source_account AND m.conversation_id = c.conversation_id
      WHERE ${conversationTypeClause("m.")}
        AND EXISTS (SELECT 1 FROM json_each(m.people) p WHERE ${aliasMatch("p.value", "m.source")})
    )
  `;
  const params: (string | number)[] = [
    ...aliasParams,
    ...(options.source ? [options.source] : []),
    ...aliasParams,
  ];

  sql += ` ORDER BY e.timestamp ASC`;

  if (options.limit) {
    sql += ` LIMIT ?`;
    params.push(options.limit);
  }

  let events = await db.query<TimelineEvent>(sql, ...params);
  const totalBeforeFilter = events.length;

  // Apply large group filtering unless --all is specified
  if (!options.all) {
    events = filterLargeGroups(events, relevantAliases, {
      groupSize: options.groupSize,
      contextHours: options.contextHours,
      contextMessages: options.contextMessages,
    });
  }

  if (events.length === 0) {
    return {
      kind: "export",
      contact,
      aliases,
      aliasSources,
      filtered: !options.all,
      totalBeforeFilter,
      events,
      text: null,
      tokenBreakdown: [],
      tokenCount: null,
    };
  }

  const attachmentDescriptions = await loadAttachmentDescriptionsForEvents(
    db,
    events,
    options.preferredDescriptionModels,
  );
  const renderIdentities = await resolveRenderIdentities(db, events);
  const replyQuotes = await loadReplyQuotesForEvents(db, events, {
    discordUserResolver: renderIdentities.discordUserResolver,
  });

  // Render all events with options
  const text = renderEvents(events, {
    compactAuthors: options.compactAuthors,
    noSummaries: options.noSummaries,
    fullTimestamps: options.fullTimestamps,
    dateHeaders: !options.fullTimestamps,
    attachmentDescriptions,
    replyQuotes,
    ...renderIdentities,
  });

  // Show breakdown by source (and sum tokens)
  const bySource = new Map<string, TimelineEvent[]>();
  for (const event of events) {
    const key = event.source;
    let group = bySource.get(key);
    if (!group) {
      group = [];
      bySource.set(key, group);
    }
    group.push(event);
  }

  let totalTokens = 0;
  const tokenBreakdown: SourceTokenBreakdown[] = [];
  for (const [source, sourceEvents] of bySource) {
    const sourceText = renderEvents(sourceEvents, {
      compactAuthors: options.compactAuthors,
      noSummaries: options.noSummaries,
      fullTimestamps: options.fullTimestamps,
      dateHeaders: !options.fullTimestamps,
      attachmentDescriptions,
      replyQuotes,
      ...renderIdentities,
    });
    const tokens = countTokens(sourceText);
    totalTokens += tokens;
    tokenBreakdown.push({ source, eventCount: sourceEvents.length, tokenCount: tokens });
  }

  return {
    kind: "export",
    contact,
    aliases,
    aliasSources,
    filtered: !options.all,
    totalBeforeFilter,
    events,
    text,
    tokenBreakdown,
    tokenCount: totalTokens,
  };
}

export async function exportRange(
  db: QueryExecutor,
  { startDate, endDate }: RangeExportParams,
  options: ExportRenderOptions,
): Promise<RangeExportResult> {
  // Query events in the date range
  const sql = `
    SELECT * FROM events
    WHERE timestamp >= ? AND timestamp < ?
    ${options.source ? "AND source = ?" : ""}
    ORDER BY timestamp ASC
    ${options.limit ? `LIMIT ${options.limit}` : ""}
  `;

  const params = options.source
    ? [startDate, endDate, options.source]
    : [startDate, endDate];

  const events = await db.query<TimelineEvent>(sql, ...params);

  if (events.length === 0) {
    return { startDate, endDate, events, text: null, tokenCount: null };
  }

  const text = await renderExportText(db, events, options);
  const tokenCount = countTokens(text);

  return { startDate, endDate, events, text, tokenCount };
}

/**
 * A SELECT of one conversation's events within the given bounds. Each source
 * and account is a SELECT of its own, which idx_events_conversation_id finds and
 * returns oldest or newest first, so an ORDER BY and LIMIT added to the whole
 * merge them without reading more. That index is of messages only, hence the
 * type clause. INDEXED BY, as SQLite can otherwise choose to read every event of
 * the source.
 */
function conversationSelect(
  columns: string,
  accounts: readonly ConversationAccount[],
  { conversationId, startDate, endDate, page }: ConversationExportParams,
): { sql: string; params: (string | number | null)[] } {
  const conditions = ["conversation_id = ?", conversationTypeClause()];
  const bounds: (string | number)[] = [conversationId];
  let from = startDate;
  if (page) {
    const cursor = parseCursor(page.cursor, { allowNullTimestamp: true });
    if (!cursor) throw new Error(`Invalid cursor "${page.cursor}"`);
    addCursorCondition(conditions, bounds, page.cursor, page.direction === "before" ? "DESC" : "ASC", "timestamp", "id");
    // A later-events cursor implies this bound, but SQLite only starts reading from it when it stands alone.
    if (page.direction === "after" && cursor.timestamp !== null && (!from || cursor.timestamp > from)) from = cursor.timestamp;
  }
  for (const [condition, value] of [["timestamp >= ?", from], ["timestamp <= ?", endDate]] as const) {
    if (!value) continue;
    conditions.push(condition);
    bounds.push(value);
  }
  const one = `SELECT ${columns} FROM events INDEXED BY idx_events_conversation_id WHERE source = ? AND source_account IS ? AND ${conditions.join(" AND ")}`;
  return {
    sql: accounts.map(() => one).join(" UNION ALL "),
    params: accounts.flatMap(({ source, sourceAccount }) => [source, sourceAccount, ...bounds]),
  };
}

/** Whether a conversation, read from these accounts, has an event within the bounds. */
export async function hasConversationEvents(
  db: QueryExecutor,
  accounts: readonly ConversationAccount[],
  bounds: ConversationExportParams,
): Promise<boolean> {
  if (accounts.length === 0) return false;
  const { sql, params } = conversationSelect("1", accounts, bounds);
  return Boolean(await db.get(`${sql} LIMIT 1`, ...params));
}

/** A limited export keeps the newest events, unless it reads forward from a cursor. */
const keepsNewest = (options: ConversationExportOptions, page: ConversationExportParams["page"]) =>
  Boolean(options.mostRecent && options.limit) && page?.direction !== "after";

export async function exportConversation(
  db: QueryExecutor,
  bounds: ConversationExportParams,
  options: ConversationExportOptions,
): Promise<ConversationExportResult> {
  const { conversationId, startDate, endDate, page } = bounds;
  const accounts = await conversationAccounts(db, conversationId, options.source);

  const read = async (within: ConversationExportParams, order: "ASC" | "DESC", limit?: number) => {
    if (accounts.length === 0) return [];
    const { sql, params } = conversationSelect("*", accounts, within);
    const ordered = `${sql} ORDER BY timestamp ${order}, id ${order}`;
    return limit
      ? db.query<TimelineEvent>(`${ordered} LIMIT ?`, ...params, limit)
      : db.query<TimelineEvent>(ordered, ...params);
  };
  const count = async () => {
    if (accounts.length === 0) return 0;
    const { sql, params } = conversationSelect("1", accounts, bounds);
    return (await db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM (${sql})`, ...params))?.count ?? 0;
  };
  const totalEventCount = options.includeTotal ? await count() : undefined;
  const render = (events: TimelineEvent[]) =>
    renderConversationResult(db, { conversationId, accounts, events, totalEventCount }, options);

  const shouldCenterOnEvent = options.aroundEventId !== undefined && !startDate && !endDate && !page;
  if (shouldCenterOnEvent) {
    const anchor = await db.get<TimelineEvent>(`SELECT * FROM events WHERE id = ? AND ${conversationTypeClause()}`, options.aroundEventId);
    const held = anchor?.conversation_id === conversationId
      && accounts.some(({ source, sourceAccount }) => source === anchor.source && sourceAccount === anchor.source_account);
    if (!anchor || !held) {
      throw new Error(`Event ${options.aroundEventId} is not a message in conversation ${conversationId}`);
    }

    const sideLimit = Math.max((options.limit ?? 0) - 1, 0);
    if (sideLimit === 0) return render([anchor]);

    const cursor = createCursor(anchor, { allowNullTimestamp: true });
    const before = await read({ conversationId, page: { cursor, direction: "before" } }, "DESC", sideLimit);
    const after = await read({ conversationId, page: { cursor, direction: "after" } }, "ASC", sideLimit);

    const desiredBefore = Math.floor(sideLimit / 2);
    const desiredAfter = sideLimit - desiredBefore;
    let beforeCount = Math.min(desiredBefore, before.length);
    let afterCount = Math.min(desiredAfter, after.length);
    let remaining = sideLimit - beforeCount - afterCount;

    const extraAfter = Math.min(remaining, after.length - afterCount);
    afterCount += extraAfter;
    remaining -= extraAfter;
    beforeCount += Math.min(remaining, before.length - beforeCount);

    const events = [
      ...before.slice(0, beforeCount).reverse(),
      anchor,
      ...after.slice(0, afterCount),
    ];
    return render(events);
  }

  const newestFirst = keepsNewest(options, page);
  const events = await read(bounds, newestFirst ? "DESC" : "ASC", options.limit);
  if (newestFirst) events.reverse();

  return render(events);
}

async function renderConversationResult(
  db: QueryExecutor,
  result: Pick<ConversationExportResult, "conversationId" | "accounts" | "events" | "totalEventCount">,
  options: ExportRenderOptions,
): Promise<ConversationExportResult> {
  const { events } = result;
  if (events.length === 0) return { ...result, text: null, tokenCount: null };

  const text = await renderExportText(db, events, options);
  const tokenCount = countTokens(text);

  return { ...result, text, tokenCount };
}
