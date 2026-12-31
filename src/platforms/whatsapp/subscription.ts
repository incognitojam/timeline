import { conversationAccounts } from "../../db/conversation-accounts";
import { conversationTitleSql, conversationTypeClause } from "../../db/conversations";
import { hiddenEventExclusionClause } from "../../db/events";
import type { QueryExecutor } from "../../db/pool";
import { phoneLabel, phoneSender } from "../../lib/phone-labels";
import { JidMap } from "./parser";
import { phoneNumberFromJid } from "./shared/jid";

export const whatsappMessageTypes = ["message:dm", "message:group"];
export const whatsappMessages = `e.type IN ('${whatsappMessageTypes.join("', '")}')`;
export const disputedLid = "WhatsApp backups disagree about this chat’s number. Follow the number chat instead.";
const unavailable = "Can’t find a unique, visible WhatsApp chat. Check the latest backup.";

export function whatsappLabel(title: string | null) {
  return phoneLabel(title, "WhatsApp conversation");
}

function jidFor(id: string) {
  return id.startsWith("+") ? id.slice(1) + "@s.whatsapp.net" : id;
}

export async function whatsappChat(db: QueryExecutor, account: string, id: string) {
  if (!id.endsWith("@lid")) return id;
  const pairs = await db.query<{ lid_jid: string; phone_jid: string }>(
    "SELECT lid_jid, phone_jid FROM whatsapp_lid_map WHERE source_account = ?", account);
  const resolved = new JidMap(pairs).resolve(id);
  if (resolved?.disputed) return;
  return phoneNumberFromJid(resolved?.phoneJid) ?? id;
}

export async function whatsappSource(db: QueryExecutor, id: string) {
  const [row, other] = await conversationAccounts(db, id, "whatsapp");
  const account = row?.sourceAccount;
  if (other) return { unavailable };
  const timer = await db.get(`SELECT 1 FROM whatsapp_backup_state b, json_each(b.chats) chat
    WHERE (b.source_account = ?1 OR ?1 IS NULL) AND chat.value ->> 0 = ?2 AND chat.value ->> 1 = 0 LIMIT 1`, account ?? null, jidFor(id));
  if (timer) return { unavailable: "Following is unavailable while disappearing messages are on in this WhatsApp chat." };
  if (!account) return { unavailable };
  const current = await whatsappChat(db, account, id);
  if (!current) return { unavailable: disputedLid };
  if (current !== id) return { unavailable };
  const visible = await db.get(`SELECT 1 FROM events e INDEXED BY idx_events_conversation_id
    WHERE e.source = 'whatsapp' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
      AND ${whatsappMessages} AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e", false, "per-event")}
    ORDER BY e.timestamp DESC LIMIT 1`, account, id);
  return visible ? { account } : { unavailable };
}

interface Message {
  id: number;
  visible: number;
  time: string;
  sender: string | null;
  is_self: number;
  title: string;
  text: string;
}

export async function whatsappBatch(db: QueryExecutor, row: {
  account: string; conversationId: string; since: string; pending: number[]; cursor: number;
}) {
  const { account, conversationId, since, pending, cursor } = row;
  const check = await whatsappSource(db, conversationId);
  if (check.account !== account) return { error: check.unavailable ?? unavailable };
  const posts = await db.query<Message>(`
    SELECT e.id, (${hiddenEventExclusionClause("e", false, "per-event")}) AS visible,
      e.timestamp AS time, ${conversationTitleSql("e")} AS title, e.content AS text,
      e.raw_data ->> '$.from_me' AS is_self, CASE WHEN m.sender_name <> m.sender_key THEN m.sender_name END AS sender
    FROM events e INDEXED BY idx_events_conversation_id
    JOIN messages m ON m.id = e.id
    WHERE e.source = 'whatsapp' AND e.source_account = ? AND e.conversation_id = ? AND ${conversationTypeClause("e.")}
      AND ${whatsappMessages} AND e.source_deleted_observed_at IS NULL AND e.timestamp > ?
      AND ${pending.length ? "e.id IN (SELECT value FROM json_each(?))" : "e.id > ?"}
    ORDER BY e.id LIMIT 10`, account, conversationId, since, pending.length ? JSON.stringify(pending) : cursor);
  return { posts, payload: () => whatsappPayload(posts) };
}

function whatsappPayload(posts: Message[]) {
  posts.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return {
    conversation: whatsappLabel(posts.at(-1)?.title ?? null),
    messages: posts.map(({ time, sender, is_self, text }) => ({
      time, sender: phoneSender(sender, null, null, is_self), is_self: Boolean(is_self), text,
    })),
  };
}
