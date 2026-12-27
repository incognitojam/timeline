import { conversationTypeClause } from "../../db/conversation-types";
import { hiddenEventExclusionClause } from "../../db/events";
import type { QueryExecutor } from "../../db/pool";
import type { TimelineEvent } from "../../db/schema";
import { asRecord, getDiscordAuthorName, getDiscordReplyMessageId, parseRawData } from "./shared/forward";
import { discordMentionsToPlainText } from "./shared/mentions";
import type { DiscordContextMessage } from "./shared/search-context";

const NEIGHBOURS = 3;
const SCAN_LIMIT = 100;
const MAX_GAP_MS = 30 * 60_000;

type Message = Pick<TimelineEvent, "id" | "source_id" | "type" | "content" | "raw_data"> & { timestamp: string };

function replyTo(type: string, raw: Record<string, unknown> | null) {
  // The chat archiver stores normalized fields, while sync keeps Discord's wire format.
  const reference = asRecord(raw?.reference);
  return getDiscordReplyMessageId(type, reference ? {
    ...raw,
    message_reference: { type: reference.type, message_id: reference.messageId },
  } : raw);
}

function contextMessage(
  row: Message, raw: Record<string, unknown> | null, relation: DiscordContextMessage["relation"], timeZone?: string,
): DiscordContextMessage {
  const author = asRecord(raw?.author);
  const archivedName = author?.nickname || author?.name;
  return {
    id: row.id, timestamp: row.timestamp, relation,
    author: getDiscordAuthorName(raw) ?? (typeof archivedName === "string" ? archivedName : null),
    content: row.content && discordMentionsToPlainText(row.content, raw, undefined, { timeZone }),
  };
}

/** Only an explicit reply can reach beyond the match's immediate surroundings. */
export async function discordSearchContext(db: QueryExecutor, id: number, timeZone?: string): Promise<DiscordContextMessage[]> {
  const match = await db.get<Omit<Message, "content"> & { source_account: string | null; conversation_id: string }>(`
    SELECT id, source_id, source_account, conversation_id, type, timestamp, raw_data
    FROM events WHERE id = ? AND source = 'discord' AND conversation_id IS NOT NULL
      AND timestamp IS NOT NULL AND type LIKE 'message:%' AND type NOT LIKE '%:call'
      AND source_deleted_observed_at IS NULL`, id);
  if (!match) return [];

  // No reverse reply index. Bound the walk before inspecting the JSON, even in a busy channel.
  const scope = `source = 'discord' AND source_account IS ? AND conversation_id = ?
    AND ${conversationTypeClause()} AND timestamp IS NOT NULL`;
  const params = [match.source_account, match.conversation_id];
  const parent = replyTo(match.type, asRecord(parseRawData(match.raw_data)));
  const rows = await db.query<Message>(`
    WITH earlier AS (
      SELECT id FROM events WHERE ${scope} AND (timestamp, id) < (?, ?)
      ORDER BY timestamp DESC, id DESC LIMIT ${SCAN_LIMIT}
    ), later AS (
      SELECT id FROM events WHERE ${scope} AND (timestamp, id) > (?, ?)
      ORDER BY timestamp, id LIMIT ${SCAN_LIMIT}
    )
    SELECT e.id, e.source_id, e.type, e.timestamp, e.content, e.raw_data
    FROM events e WHERE e.id IN (
      SELECT id FROM events WHERE id = ? AND source = 'discord' AND source_account IS ?
        AND conversation_id = ? AND source_id IS ? AND timestamp = ?
      UNION ALL SELECT id FROM earlier UNION ALL SELECT id FROM later
      UNION ALL SELECT id FROM events WHERE source = 'discord' AND source_id = ?
        AND source_account IS ? AND conversation_id = ?
    ) AND e.source_deleted_observed_at IS NULL AND e.timestamp IS NOT NULL
      AND e.type LIKE 'message:%' AND e.type NOT LIKE '%:call' AND ${hiddenEventExclusionClause("e", false, "per-event")}
    ORDER BY e.timestamp, e.id`,
    ...params, match.timestamp, id, ...params, match.timestamp, id,
    id, ...params, match.source_id, match.timestamp, parent, ...params);
  const at = rows.findIndex(row => row.id === id);
  if (at < 0) return [];

  const messages: DiscordContextMessage[] = [];
  let replies = 0;
  for (const [i, row] of rows.entries()) {
    if (i === at) continue;
    const isParent = parent !== null && row.source_id === parent;
    if (i < at - NEIGHBOURS && !isParent) continue;
    if (i > at && replies === NEIGHBOURS) break;
    const raw = asRecord(parseRawData(row.raw_data));
    const isReply = i > at && match.source_id !== null && replyTo(row.type, raw) === match.source_id;
    const nearby = Math.abs(i - at) <= NEIGHBOURS && Math.abs(Date.parse(row.timestamp) - Date.parse(match.timestamp)) <= MAX_GAP_MS;
    if (!nearby && !isParent && !isReply) continue;
    if (isReply) replies++;
    messages.push(contextMessage(row, raw, isParent ? "parent" : isReply ? "reply" : "nearby", timeZone));
  }
  return messages;
}
