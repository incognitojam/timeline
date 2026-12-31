import { conversationAccounts } from "../../db/conversation-accounts";
import { conversationTypeClause } from "../../db/conversation-types";
import { hiddenEventExclusionClause } from "../../db/events";
import type { QueryExecutor } from "../../db/pool";
import { conversationTitleSql } from "../../db/conversations";
import { normalizePhoneNumber } from "../../lib/phone";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";

const folderJoin = `LEFT JOIN google_messages_folders f ON f.source_account = e.source_account
  AND f.native_id = e.raw_data ->> '$.conversation_id'`;

export async function googleMessagesSource(db: QueryExecutor, conversationId: string, starting = true) {
  const config = getSyncSourceRow("google-messages");
  if (!config?.enabled) return { unavailable: "Google Messages sync is off." };
  const [row, other] = await conversationAccounts(db, conversationId, "google-messages");
  const account = row?.sourceAccount;
  if (!account || other) return { unavailable: "Choose a Google Messages conversation stored under just one account." };
  const settings = parseSyncSourceSettings(config);
  if (typeof settings.account !== "string" || settings.account.trim() !== account) {
    return { unavailable: "Choose a conversation from the paired Google Messages account." };
  }
  if (starting) {
    const visible = await db.get(`SELECT 1 FROM events e
      WHERE e.source = 'google-messages' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
        AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")} LIMIT 1`, account, conversationId);
    if (!visible) return { unavailable: "Choose a visible Google Messages conversation." };
  }
  const latest = await db.get<{ folder: string | null }>(`
    SELECT coalesce(f.folder, e.raw_data ->> '$.folder') AS folder FROM events e ${folderJoin}
    WHERE e.source = 'google-messages' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
    ORDER BY e.timestamp DESC, e.id DESC LIMIT 1`, account, conversationId);
  if (latest?.folder != null && latest.folder !== "INBOX" && latest.folder !== "ARCHIVE") {
    return { unavailable: "Choose a Google Messages conversation outside Spam & blocked." };
  }
  return { account };
}

interface Message {
  id: number;
  visible: number;
  time: string;
  title: string | null;
  sender: string | null;
  address: string | null;
  identity: string | null;
  is_self: number;
  text: string;
}

async function hiddenParticipant(db: QueryExecutor, conversationId: string) {
  // Incoming group events list only the sender and owner. The title can name everyone.
  // Conversation ids keep some addresses as written, such as "(202) 555-0123". Identities never do.
  return db.get(`SELECT 1 FROM identities i JOIN contacts c ON c.id = i.contact_id
    WHERE i.platform = 'phone' AND i.platform_id IN (SELECT value FROM json_each(?)) AND c.hidden = 1 LIMIT 1`,
    JSON.stringify(conversationId.split("~").map(normalizePhoneNumber)));
}

/** The name chats get, without phone numbers. Timeline's own pages show the owner the title as Messages does. */
export async function googleMessagesLabel(db: QueryExecutor, conversationId: string, title: string | null, forOwner = false) {
  const hidden = await hiddenParticipant(db, conversationId);
  if (forOwner) return hidden ? "Hidden conversation" : title;
  return conversationName(hidden ? null : title);
}

export async function googleMessagesBatch(db: QueryExecutor, row: {
  account: string; conversationId: string; since: string; pending: number[]; cursor: number;
}) {
  const { account, conversationId, since, pending, cursor } = row;
  const check = await googleMessagesSource(db, conversationId, false);
  if (check.account !== account) return;
  const hidden = await hiddenParticipant(db, conversationId);
  return db.query<Message>(`
    SELECT e.id, (${hiddenEventExclusionClause("e")}) AS visible, e.timestamp AS time, ${hidden ? "NULL" : conversationTitleSql("e")} AS title,
      coalesce(nullif(trim(c.display_name), ''), nullif(trim(i.display_name), '')) AS sender,
      i.platform_id AS identity, e.type LIKE '%:sent' AS is_self,
      CASE WHEN e.type LIKE '%:received' THEN coalesce(nullif(e.raw_data ->> '$.sender_number', ''), substr(e.people ->> '$[0]', 7)) END AS address,
      coalesce(nullif(e.content, ''), CASE WHEN e.raw_data ->> '$.media[0].mime_type' LIKE 'image/%' THEN '[Photo]' ELSE '[No text]' END) AS text
    FROM events e ${pending.length ? "NOT INDEXED" : "INDEXED BY idx_events_conversation_id"}
    ${folderJoin}
    LEFT JOIN identities i ON i.platform = 'phone' AND i.platform_id = substr(e.people ->> '$[0]', 7)
    LEFT JOIN contacts c ON c.id = i.contact_id
    WHERE e.source = 'google-messages' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
      AND e.source_deleted_observed_at IS NULL AND e.raw_data ->> '$.folder' IN ('INBOX', 'ARCHIVE')
      AND (f.folder IS NULL OR f.folder IN ('INBOX', 'ARCHIVE'))
      AND e.timestamp >= ? AND julianday(e.timestamp) > julianday(?)
      AND ${pending.length ? "e.id IN (SELECT value FROM json_each(?))" : "e.id > ?"}
    ORDER BY e.id LIMIT 10`, account, conversationId, since.slice(0, 10), since, pending.length ? JSON.stringify(pending) : cursor);
}

// The same address can appear alone as a sender or inside a participant-built title.
export function phoneLabel(value: string | null | undefined, fallback: string) {
  const label = value?.trim();
  if (!label || !/\p{L}/u.test(label) || /@|gm:|gm-participant-/i.test(label)) return fallback;
  return (label.match(/\p{Nd}/gu)?.length ?? 0) >= 5 ? fallback : label;
}

function conversationName(title: string | null | undefined) {
  return phoneLabel(title, "Google Messages conversation");
}

export function phoneSender(sender: string | null, address: string | null, identity: string | null, self: number | null) {
  // Phone normalization can collapse unrelated business addresses such as O2 and Shop2 to the same identity.
  const label = address && /\p{L}/u.test(address) && identity !== address ? address : sender ?? address;
  return phoneLabel(label, self ? "You" : "Unknown sender");
}

export function googleMessagesPayload(batch: Message[]) {
  batch.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return {
    conversation: conversationName(batch.at(-1)?.title),
    messages: batch.map(({ time, sender, address, identity, is_self, text }) => {
      return { time, sender: phoneSender(sender, address, identity, is_self), is_self: Boolean(is_self), text };
    }),
  };
}
