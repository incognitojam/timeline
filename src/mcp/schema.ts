/**
 * get_schema's overview: what a model needs to write correct SQL for run_sql,
 * with recipes that schema.test.ts runs.
 */

import { conversationTypeClause } from "../db/conversation-types";
import type { SourceStats } from "../db/queries";
import { sourceFeed } from "./freshness";

/** Worked queries shown in the overview, each run by schema.test.ts. */
export const SCHEMA_RECIPES = [
  {
    label: "Keyword search in a date range: MATCH uses the index, where lower(title) LIKE '%mount si%' OR lower(content) LIKE ... tests rows one by one (a column filter, MATCH 'content: hike', also works)",
    sql: `SELECT e.id, e.timestamp, e.source, e.title FROM events_fts f JOIN events e ON e.id = f.rowid WHERE events_fts MATCH '"mount si"' AND e.timestamp >= '2026-10-01' AND e.timestamp < '2026-11-01' ORDER BY e.timestamp DESC LIMIT 20`,
  },
  {
    label: "Chat events contact 2 is in, group chats included (bound the time: this reads each row's people)",
    sql: `SELECT e.id, e.timestamp, e.source, e.content FROM events e WHERE e.timestamp >= '2026-10-01' AND e.timestamp < '2026-11-01' AND ${conversationTypeClause("e.")} AND EXISTS (SELECT 1 FROM json_each(e.people) p JOIN identities i ON p.value = i.platform||':'||i.platform_id WHERE i.contact_id = 2) ORDER BY e.timestamp LIMIT 100`,
  },
  {
    label: "Who spoke in this Discord server this UTC month? Substitute the server ID",
    sql: `SELECT sender_key, sender_name, count(*) AS posts FROM messages WHERE source='discord' AND kind='server_channel' AND server_id='720000000000000001' AND timestamp >= date('now','start of month') AND timestamp < date('now','start of month','+1 month') GROUP BY sender_key, sender_name ORDER BY posts DESC, sender_key`,
  },
  {
    label: "Who reacted to a Discord message? Substitute its timeline event ID. Actor lists may be incomplete",
    sql: `SELECT u.value->>'$.id' AS actor_id, u.value->>'$.name' AS actor_name, r.value->>'$.emoji.name' AS emoji FROM events e, json_each(e.raw_data,'$.reactions') r, json_each(CASE WHEN r.type='object' THEN r.value END,'$.users') u WHERE e.source='discord' AND e.id=1 AND u.type='object'`,
  },
  {
    label: "Top Spotify artists",
    sql: `SELECT substr(t.value, 8) AS artist, count(*) AS plays FROM events e, json_each(e.tags) t WHERE e.source = 'spotify' AND e.type = 'listen:track' AND e.timestamp >= '2026-10-01' AND t.value LIKE 'artist:%' GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
  },
] as const;

/** get_schema with no source. */
export function renderSchemaOverview(sources: SourceStats[], latest: Map<string, string | null>): string {
  const totals = new Map<string, number>();
  for (const s of sources) totals.set(s.source, (totals.get(s.source) ?? 0) + s.count);
  const catalog = [...totals]
    .sort((a, b) => b[1] - a[1])
    .map(([source, n]) => {
      const { kind } = sourceFeed(source);
      return `${source} ${n} ${latest.get(source)?.slice(0, 10) ?? "undated"}${kind ? " " + kind : ""}`;
    })
    .join(", ");
  return [
    "SQLite. Timestamps are UTC ISO 8601 text; daily records (health, card and bank transactions with no time) sit at T00:00:00Z; a few keep a local offset (google-health sleep: ...-08:00). For a UTC day across sources, bound timestamp a day wide either side, then test date(timestamp) = '2026-10-05'.",
    "",
    "events: id, source, source_account, type, timestamp, end_timestamp, duration_ms, title, content, people, tags, location_name, latitude, longitude, conversation_id, raw_data (large JSON: json_extract; get_schema(source) lists types and paths)",
    `- A chat event: ${conversationTypeClause()}. Add type NOT LIKE 'call:%' for messages only; it also matches AI-assistant sessions (claude-code:message:user), so filter source too.`,
    "- (source, source_account, conversation_id) is one chat; conversation_id is set only on chat events, and title usually names the chat (for a DM, the other person).",
    "- A bank transaction's source_account is an id; get_schema(source=\"bank\") gives each account's name.",
    "- people: JSON array of \"platform:id\"; a message lists its sender first. tags: JSON array; Spotify adds \"artist:<name>\" and \"album:<name>\".",
    "- Full text on title, content, location_name: events_fts (words as written, \"phrases\", prefix*) and events_fts_stemmed (English stems, single words; what query_events uses).",
    "",
    "messages(id, source, source_account, source_id, type, timestamp, conversation_id, title, content, sender_key, sender_name, is_self, is_bot, kind, server_id, server, channel, reaction_count, reply_to_source_id): human chat services, including bot posts. kind is dm/group/server_channel when known. server_id identifies a Discord guild; names can change. is_bot is a Discord author flag; older rows can undercount bots. Phone, Google Messages, Reddit and LinkedIn have NULL kind. is_self is NULL for unlinked senders; sender_name falls back to sender_key. Join events USING(id) for people.",
    "reaction_count sums recorded reactions (0 for an empty array, NULL when absent or unsupported; Facebook, Instagram and Google Messages often omit empty arrays, so avg(reaction_count) can exclude unreacted messages). Discord reply_to_source_id identifies an explicit reply target even if absent locally; join target t ON t.source=m.source AND t.source_account IS m.source_account AND t.source_id=m.reply_to_source_id.",
    "conversation_summaries: one row per source, source_account and conversation_id (join nullable source_account with IS) with title, message_count, first_message and last_message.",
    "Probe the 150-row cap with ORDER BY timestamp, id LIMIT 151; Showing 150 of 151 rows means another row exists. Continue after the last returned timestamp/id.",
    "Display attachment-only messages with CASE WHEN coalesce(content,'')='' AND type LIKE '%:attachment' THEN '[attachment]' ELSE content END.",
    "",
    "contacts(id, display_name, notes, hidden, date_of_birth, is_self); identities(contact_id, platform, platform_id, display_name, username) map people's \"platform:id\" to contacts. A name LIKE on people also matches that person's Spotify listens (spotify:<user>) and misses ids such as phone numbers: join identities.",
    "event_people(event_id, person, timestamp, is_sender) indexes events by person (\"platform:id\"); a group message is filed under its sender only. Fast for what a contact sent.",
    "contact_memories(contact_id, content, created_at): facts saved about contacts.",
    "",
    ...SCHEMA_RECIPES.flatMap((r) => [`${r.label}:`, `  ${r.sql}`]),
    "If you wrote SQL because no tool did what you needed, tell the owner with send_feedback.",
    "",
    "Event dates and feed types do not show sync health. Use get_schema(source, status_only=true).",
    `Sources (event count, latest date, feed where known): ${catalog}`,
  ].join("\n");
}
