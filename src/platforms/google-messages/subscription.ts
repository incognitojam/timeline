import { conversationAccounts } from "../../db/conversation-accounts";
import { conversationTypeClause } from "../../db/conversation-types";
import { hiddenEventExclusionClause } from "../../db/events";
import type { QueryExecutor } from "../../db/pool";
import { conversationTitleSql } from "../../db/conversations";
import { googleMessagesRefresh } from "./sync";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";

export async function googleMessagesSource(db: QueryExecutor, conversationId: string, nativeId?: string) {
  const config = getSyncSourceRow("google-messages");
  if (!config?.enabled) return { unavailable: "Google Messages sync is off." };
  const [row, other] = await conversationAccounts(db, conversationId, "google-messages");
  const account = row?.sourceAccount;
  if (!account || other) return { unavailable: "Choose a Google Messages conversation stored under just one account." };
  const settings = parseSyncSourceSettings(config);
  if (!nativeId) {
    const result = await googleMessagesRefresh.resolve({ db, conversationId, accounts: [account], settings });
    if (!result.ok) return { unavailable: result.reason };
    const visible = await db.get(`SELECT 1 FROM events e
      WHERE e.source = 'google-messages' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
        AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")} LIMIT 1`, account, conversationId);
    if (!visible) return { unavailable: "Choose a visible Google Messages conversation." };
    nativeId = result.target.nativeId;
  }
  if (!nativeId || typeof settings.account !== "string" || settings.account.trim() !== account) {
    return { unavailable: "Choose a conversation from the paired Google Messages account." };
  }
  const latest = await db.get<{ folder: string }>(
    "SELECT folder FROM google_messages_folders WHERE source_account = ? AND native_id = ?", account, nativeId,
  ) ?? await db.get<{ folder: string }>(`SELECT raw_data ->> '$.folder' AS folder FROM events
    WHERE source = 'google-messages' AND source_account = ? AND conversation_id = ? AND ${conversationTypeClause()}
      AND raw_data ->> '$.conversation_id' = ?
    ORDER BY timestamp DESC, id DESC LIMIT 1`, account, conversationId, nativeId);
  if (latest?.folder !== "INBOX" && latest?.folder !== "ARCHIVE") {
    return { unavailable: "Choose a Google Messages conversation outside Spam & blocked." };
  }
  return { account, nativeId };
}

interface Message {
  id: number;
  visible: number;
  time: string;
  title: string | null;
  sender: string | null;
  is_self: number;
  text: string;
}

export async function googleMessagesBatch(db: QueryExecutor, row: {
  account: string; conversationId: string; nativeId?: string; since: string; pending: number[]; cursor: number;
}) {
  const { account, conversationId, nativeId, since, pending, cursor } = row;
  if (!nativeId) return;
  const check = await googleMessagesSource(db, conversationId, nativeId);
  if (check.account !== account) return;
  // Incoming group events list only the sender and owner. The title can name everyone.
  const addresses = conversationId.split("~");
  const hidden = await db.get(`SELECT 1 FROM identities i JOIN contacts c ON c.id = i.contact_id
    WHERE i.platform = 'phone' AND i.platform_id IN (SELECT value FROM json_each(?)) AND c.hidden = 1 LIMIT 1`,
    JSON.stringify(addresses));
  const messages = await db.query<Message>(`
    SELECT e.id, (${hiddenEventExclusionClause("e")}) AS visible, e.timestamp AS time, ${conversationTitleSql("e")} AS title,
      coalesce(c.display_name, i.display_name) AS sender, e.type LIKE '%:sent' AS is_self,
      coalesce(nullif(e.content, ''), CASE WHEN e.raw_data ->> '$.media[0].mime_type' LIKE 'image/%' THEN '[Photo]' ELSE '[No text]' END) AS text
    FROM events e ${pending.length ? "NOT INDEXED" : "INDEXED BY idx_events_conversation_id"}
    LEFT JOIN identities i ON i.platform = 'phone' AND i.platform_id = substr(e.people ->> '$[0]', 7)
    LEFT JOIN contacts c ON c.id = i.contact_id
    WHERE e.source = 'google-messages' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
      AND e.raw_data ->> '$.conversation_id' = ? AND e.source_deleted_observed_at IS NULL AND e.raw_data ->> '$.folder' IN ('INBOX', 'ARCHIVE')
      AND e.timestamp >= ? AND julianday(e.timestamp) > julianday(?)
      AND ${pending.length ? "e.id IN (SELECT value FROM json_each(?))" : "e.id > ?"}
    ORDER BY e.id LIMIT 10`, account, conversationId, nativeId, since.slice(0, 10), since, pending.length ? JSON.stringify(pending) : cursor);
  for (const message of messages) {
    if (hidden || addresses.some(address => message.title?.includes(address))) message.title = null;
    if (message.sender && addresses.includes(message.sender)) message.sender = null;
  }
  return messages;
}

// Both contact labels and participant-built group titles can contain formatted numbers.
function name(value: string | null | undefined, fallback: string) {
  return value?.trim() && !/\p{N}/u.test(value) ? value : fallback;
}

export function googleMessagesPayload(batch: Message[]) {
  batch.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return {
    conversation: name(batch.at(-1)?.title, "Google Messages conversation"),
    messages: batch.map(({ time, sender, is_self, text }) => ({
      time, sender: name(sender, is_self ? "You" : "Unknown sender"), is_self: Boolean(is_self), text,
    })),
  };
}
