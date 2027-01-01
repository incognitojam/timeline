import { getAppStateDb } from "../db/app-state";
import { listInboxSourceRows } from "../inbox/sources-store";
import { inboxParser } from "../inbox/process";
import { sourceFeed } from "../mcp/freshness";
import { phoneLabel, phoneSender } from "../lib/phone-labels";
import { whatsappLabel } from "../platforms/whatsapp/subscription";
import { conversationTitleSql } from "../db/conversations";
import { googleMessagesLabel } from "../platforms/google-messages/subscription";
import { Database } from "../db/sqlite";
import { addSourceAndTypeFilters, addTextSearch, hasPositiveSearchTerm, hiddenEventExclusionClause } from "../db/events";
import { formatIdentifier, getIdentitiesForContact } from "../db/identities";
import type { QueryExecutor } from "../db/pool";
import { typeFilter, unknownSource, unknownType } from "../mcp/filters";
import { CODING_AGENT_SOURCES } from "../shared/grouping";
import { recordingPerson } from "../shared/recording-contacts";
import { DECLARED_SOURCES, LEGACY_ONLY_SOURCES } from "../shared/sources";
import { SYSTEM_SOURCES } from "../shared/system-sources";
import { getSyncSourceRow, parseSyncSourceSettings } from "../sync/config";

export interface EventFilter {
  source?: string;
  type?: string;
  contact?: number;
  query?: string;
}

const excluded = new Set(["recall", "gmail", ...CODING_AGENT_SOURCES, ...LEGACY_ONLY_SOURCES, ...SYSTEM_SOURCES.map(s => s.id)]);
const eligible = DECLARED_SOURCES.filter(s => s.eventTypes?.length && !excluded.has(s.id)).map(s => s.id);
const pageSize = 500;
const freshness = 2 * 86400000;

export function feeds() {
  const watched = new Set(listInboxSourceRows(getAppStateDb()).filter(row => row.config.enabled !== false)
    .map(row => inboxParser(row.config.parser)?.eventSource));
  return eligible.filter(s => {
    if (s === "google-calendar") return false;
    if (watched.has(s)) return true;
    const feed = sourceFeed(s);
    return feed.kind === "sync" && (s !== "whatsapp" || feed.jobs.some(job => getSyncSourceRow(job.name)?.enabled));
  });
}

export async function describeFilter(db: QueryExecutor, filter: EventFilter, forOwner = false) {
  const name = filter.contact ? await db.get<{ display_name: string }>(
    "SELECT display_name FROM contacts WHERE id = ? AND hidden = 0", filter.contact) : null;
  const messages = filter.type === "message" || (!filter.type && filter.source === "google-messages");
  const what = messages ? "Messages" : filter.type === "transaction" ? "Transactions" : filter.type ? "Events of type " + filter.type : "Events";
  const contact = forOwner && name ? name.display_name : phoneLabel(name?.display_name, name ? "a contact" : "an unavailable contact");
  const who = filter.contact ? (messages ? " with " : " involving ") + contact : "";
  const where = filter.source?.split(",").map(id => DECLARED_SOURCES.find(s => s.id === id)?.label ?? id).join(", ");
  return what + who + (where ? " on " + where : "") + (filter.query ? " matching “" + filter.query + "”" : "");
}

export function validateFilter(filter: EventFilter) {
  const sources = filter.source?.split(",").map(s => s.trim()).filter(Boolean) ?? [];
  const available = feeds();
  const blocked = sources.filter(s => excluded.has(s));
  const reason = "Agent and recall activity can loop, system and retired sources aren’t live feeds, and Gmail needs separate approval.";
  if (blocked.length && blocked.length === sources.length) return { error: `${blocked.join(", ")} cannot be followed. ${reason}` };
  const error = unknownSource(sources.filter(s => !excluded.has(s))) ?? unknownType(filter.type, filter.source);
  if (error) return { error };
  filter.source = [...new Set(sources)].sort().join(",") || undefined;
  filter.type = typeFilter(filter.type)?.split(",").filter(Boolean).sort().join(",") || undefined;
  if (!filter.contact && !filter.type && (!filter.source || available.every(s => sources.includes(s))) &&
    (!filter.query || !hasPositiveSearchTerm(filter.query))) return { error: "Narrow the filter by source, type, contact or a positive search term." };
  return checkCoverage(filter, sources, available, blocked.length ? reason : undefined);
}

function checkCoverage(filter: EventFilter, sources: string[], available: string[], reason?: string) {
  const types = filter.type?.split(",") ?? [];
  const usable = (sources.length ? sources : available).filter(s => available.includes(s) &&
    (!types.length || types.some(type => !unknownType(type, s))));
  const skipped = sources.filter(s => !usable.includes(s));
  const why = "Calendar entries can arrive before they happen. Other sources need scheduled sync or a watched folder.";
  if (!usable.length) return { error: `${filter.source || filter.type} cannot be followed. ${why}` };
  if (sources.length) filter.source = [...new Set(usable)].sort().join(",");
  const skippedTypes = types.filter(t => unknownType(t, usable.join(",")));
  if (skippedTypes.length) filter.type = types.filter(t => !skippedTypes.includes(t)).join(",");
  const omitted = [...skipped, ...skippedTypes];
  return { notice: omitted.length ? `Skipped ${omitted.join(", ")}. ${reason ?? why} ` :
    !sources.length ? "Only synced and watched sources qualify. Calendar, agents, recall, system sources and Gmail are excluded. " : "" };
}

export interface Candidate {
  id: number;
  source: string;
  type: string;
  timestamp: string;
  account: string;
  conversation: string | null;
  title: string | null;
  content: string | null;
  location_name: string | null;
  people: string | null;
  livePost: number;
}

export async function newEvents(db: QueryExecutor, cursor: number) {
  const ids = await db.query<{ id: number }>("SELECT id FROM events WHERE id > ? ORDER BY id LIMIT ?", cursor, pageSize);
  return { cursor: ids.at(-1)?.id ?? cursor, more: ids.length === pageSize, events: await visibleEvents(db, ids.map(r => r.id)) };
}

// event_people indexes only the sender of a group message, but a group DM's
// name can list every recipient.
export const hiddenInGroupDm = `(e.source = 'discord' AND e.type LIKE 'message:group%' AND EXISTS (
  SELECT 1 FROM json_each(e.people) listed
  CROSS JOIN identities i ON i.platform = 'discord' AND i.platform_id = substr(listed.value, instr(listed.value, ':') + 1)
  CROSS JOIN contacts c ON c.id = i.contact_id WHERE c.hidden = 1
))`;

export async function visibleEvents(db: QueryExecutor, ids: number[]) {
  if (!ids.length) return [];
  const settings = getSyncSourceRow("google-messages");
  const paired = settings?.enabled && parseSyncSourceSettings(settings).account;
  return db.query<Candidate>(`SELECT e.id, e.source, e.type, e.timestamp, e.source_account AS account, e.conversation_id AS conversation,
      CASE WHEN NOT ${hiddenInGroupDm} THEN e.title END AS title, e.content, e.location_name, e.people, e.import_batch GLOB 'discord-api-*' AS livePost
    FROM events e NOT INDEXED
    WHERE e.id IN (SELECT value FROM json_each(?)) AND e.source IN (SELECT value FROM json_each(?))
      AND e.source_deleted_observed_at IS NULL
      AND (julianday(e.imported_at) - julianday(e.timestamp)) * 86400000 BETWEEN -1000 AND ?
      AND julianday(e.timestamp) <= julianday('now')
      AND (e.source <> 'google-messages' OR (e.source_account = ?
        AND e.raw_data ->> '$.folder' IN ('INBOX','ARCHIVE')
        AND NOT EXISTS (SELECT 1 FROM google_messages_folders f WHERE f.source_account=e.source_account
          AND f.native_id=e.raw_data ->> '$.conversation_id' AND f.folder NOT IN ('INBOX','ARCHIVE'))))
      AND NOT EXISTS (SELECT 1 FROM event_people p JOIN contacts c ON p.person = 'contact:' || c.id
        WHERE p.event_id = e.id AND c.hidden = 1)
      AND ${hiddenEventExclusionClause("e", false, "per-event")}
    ORDER BY e.id`, JSON.stringify(ids), JSON.stringify(feeds()), freshness, typeof paired === "string" ? paired : null);
}

// Run query_events predicates on just this page. Even a common prefix must
// never enumerate the historical FTS vocabulary or its posting lists.
export async function matchEvents(db: QueryExecutor, events: Candidate[], filters: EventFilter[]) {
  if (!events.length) return filters.map(() => [] as Candidate[]);
  using page = new Database(":memory:");
  page.exec(`CREATE TABLE candidates (id INTEGER PRIMARY KEY, source, type, title, content, location_name);
    CREATE VIRTUAL TABLE events_fts USING fts5(title, content, location_name);
    CREATE VIRTUAL TABLE events_fts_stemmed USING fts5(title, content, location_name, tokenize='porter unicode61', detail=none);`);
  const insert = page.prepare("INSERT INTO candidates VALUES (?, ?, ?, ?, ?, ?)");
  for (const e of events) insert.run(e.id, e.source, e.type, e.title, e.content, e.location_name);
  if (filters.some(f => f.query)) {
    for (const table of ["events_fts", "events_fts_stemmed"]) page.exec(`INSERT INTO ${table}(rowid,title,content,location_name) SELECT id,title,content,location_name FROM candidates`);
  }
  return Promise.all(filters.map(async filter => {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    addSourceAndTypeFilters(conditions, params, filter.source, filter.type);
    if (filter.query) addTextSearch(conditions, params, filter.query);
    const ids = new Set(page.query<{ id: number }, (string | number)[]>(`SELECT e.id FROM candidates e WHERE ${conditions.join(" AND ") || "1"}`).all(...params).map(r => r.id));
    if (!filter.contact) return events.filter(e => ids.has(e.id));
    if (!await db.get("SELECT 1 FROM contacts WHERE id = ? AND hidden = 0", filter.contact)) return [];
    const identities = await getIdentitiesForContact(db, filter.contact);
    const people = new Set([...identities.map(i => formatIdentifier(i.platform, i.platform_id)), `contact:${filter.contact}`, recordingPerson(filter.contact)]);
    return events.filter(e => ids.has(e.id) && e.people && JSON.parse(e.people).some((p: string) => people.has(p)));
  }));
}

export async function filterPayload(db: QueryExecutor, events: Candidate[]) {
  const messages = await db.query<{
    id: number; title: string | null; sender: string | null; is_self: number | null; channel: string | null; server: string | null;
    address: string | null; identity: string | null;
  }>(`SELECT m.id, m.server, m.channel, CASE WHEN m.source='whatsapp' THEN ${conversationTitleSql("e")} END AS title,
      CASE WHEN m.source='google-messages' THEN m.type LIKE '%:sent'
        WHEN m.source='whatsapp' THEN e.raw_data ->> '$.from_me' ELSE m.is_self END AS is_self,
      CASE WHEN m.sender_name <> m.sender_key THEN m.sender_name ELSE e.raw_data ->> '$.author.username' END AS sender,
      CASE WHEN m.type LIKE '%:received' THEN e.raw_data ->> '$.sender_number' END AS address,
      substr(m.sender_key, 7) AS identity
    FROM messages m JOIN events e ON e.id=m.id WHERE m.id IN (SELECT value FROM json_each(?))`, JSON.stringify(events.map(e => e.id)));
  return Promise.all(events.map(async e => {
    const data = { id: e.id, source: e.source, type: e.type, time: e.timestamp, place: e.location_name?.slice(0, 160), text: e.content?.slice(0, 800) };
    const m = messages.find(row => row.id === e.id);
    if (!m && e.source === "whatsapp") return { ...data, title: whatsappLabel(e.title) };
    // Only a group DM with a hidden recipient has no title. Naming it here keeps the label out of keyword matches.
    const title = e.source === "discord" ? e.title ?? "Group DM" : e.title;
    if (!m) return { ...data, title: title?.slice(0, 160) };
    const phone = e.source !== "discord";
    const sender = phone ? phoneSender(m.sender, m.address, m.identity, m.is_self) : m.sender;
    const conversation = e.source === "google-messages" ? await googleMessagesLabel(db, e.conversation ?? "", e.title)
      : e.source === "whatsapp" ? whatsappLabel(m.title)
      : phone ? phoneLabel(e.title, "Conversation")
      : e.type.startsWith("message:group") ? title : m.channel || title;
    return { ...data, sender: sender?.slice(0, 160), is_self: Boolean(m.is_self), conversation: conversation?.slice(0, 160), server: m.server?.slice(0, 160) };
  }));
}
