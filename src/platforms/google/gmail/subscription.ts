import { createHash } from "node:crypto";
import type { QueryExecutor } from "../../../db/pool";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { gmailGrant } from "./auth";
import { cleanHeader, parseThread, threadRef, visibleGmailThreads } from "./preview";
import { GmailError, GMAIL_BATCH_SIZE, read, searchGrant } from "./sync";
import { gmailText } from "./text";

export const GMAIL_CHECK_MS = 5 * 60_000;

// Gmail can return late messages and several with the same internalDate.
// Keep the original search floor and the IDs retired since then.
export interface GmailCursor {
  fetchedAt: number;
  retired: string[];
  pending: string[];
  batchId?: string;
  pendingSession?: string;
}

// Hide cached subjects after visibility changes until the thread has been
// checked again. No participant addresses need to be retained.
export async function gmailVisibility(db: QueryExecutor) {
  const hidden = await db.query(`SELECT c.is_self, i.platform_id FROM contacts c
    LEFT JOIN identities i ON i.contact_id = c.id
    WHERE c.hidden = 1 AND (c.is_self = 1 OR instr(i.platform_id, '@') > 0)
    ORDER BY c.id, i.platform_id`);
  return createHash("sha256").update(JSON.stringify(hidden)).digest("hex");
}

export function gmailProblem(account: string, grant: ReturnType<typeof gmailGrant>) {
  if (!grant) return "Delivery paused. Reconnect Gmail in Settings.";
  if (account !== grant.account) return "Delivery paused. Reconnect the original Gmail account.";
  return null;
}

const message = threadRef.extend({ labelIds: z.array(z.string()).default([]) });
const thread = threadRef.extend({ messages: z.array(message.passthrough()) });
const changed = "The Gmail conversation changed. Timeline will check again.";
export const unavailable = "This conversation is unavailable. Check Gmail and hidden contacts.";

export async function gmailConversation(db: Database, id: string, grantId: string, signal: AbortSignal) {
  const grant = await searchGrant(grantId);
  signal.throwIfAborted();
  const raw = await read("threads/" + id, {
    format: "metadata", fields: "id,messages(id,internalDate,labelIds,payload(headers(name,value)))",
  }, grant, signal);
  if (!raw) throw new GmailError("Conversation no longer available in Gmail.");
  const data = thread.parse(raw);
  if (data.id !== id || gmailGrant()?.grant !== grantId) throw new GmailError(changed);
  const items = data.messages.flatMap(item => {
    const parsed = parseThread({ id, messages: [item] }, "", Infinity, true);
    if (!parsed.messages.length) {
      if (item.labelIds.some(label => ["SPAM", "TRASH", "DRAFT"].includes(label))) return [];
      throw new GmailError(unavailable);
    }
    return [{ id: item.id, mail: parsed.messages[0] }];
  }).sort((a, b) => a.mail.time.localeCompare(b.mail.time));
  if (!items.length || !visibleGmailThreads(db, [{ id, messages: items.map(item => item.mail) }]).length) {
    throw new GmailError(unavailable);
  }
  return items;
}

export async function gmailBatch(db: Database, id: string, cursor: GmailCursor, grantId: string, signal: AbortSignal) {
  const items = await gmailConversation(db, id, grantId, signal);
  const retired = new Set(cursor.retired);
  const fresh = items.filter(item => Date.parse(item.mail.time) > cursor.fetchedAt && !retired.has(item.id));
  const batch = cursor.pending.length ? fresh.filter(item => cursor.pending.includes(item.id)) : fresh.slice(0, GMAIL_BATCH_SIZE);
  // Retire missing IDs too. A prior attempt may have reached T3 before
  // a message went to trash, and restoring it must not send it twice.
  for (const pending of cursor.pendingSession ? cursor.pending : []) {
    if (!batch.some(item => item.id === pending)) cursor.retired.push(pending);
  }
  cursor.pending = batch.map(item => item.id);
  if (!batch.length) return;
  const bodies = await Promise.all(batch.map(async item => {
    const grant = await searchGrant(grantId);
    const raw = await read("messages/" + item.id, {
      format: "full", fields: "id,threadId,internalDate,labelIds,payload",
    }, grant, signal);
    if (!raw) throw new GmailError(changed);
    const full = message.extend({ threadId: z.literal(id), id: z.literal(item.id), payload: z.unknown() }).parse(raw);
    const current = parseThread({ id, messages: [raw] }, "", Infinity, true);
    if (JSON.stringify(current.messages[0]) !== JSON.stringify(item.mail)) throw new GmailError(changed);
    const body = gmailText(full.payload, true);
    const { time, subject, from, sent } = item.mail;
    return {
      from: cleanHeader(from.name ? `${from.name} <${from.address}>` : from.address).slice(-500),
      subject: cleanHeader(subject), time, is_self: sent,
      text: body?.text ?? "", truncated: body?.truncated ?? true,
    };
  }));
  return {
    bodies,
    async recheck() {
      const latest = await gmailConversation(db, id, grantId, signal);
      return batch.every(item => latest.some(other => other.id === item.id && JSON.stringify(other.mail) === JSON.stringify(item.mail)));
    },
  };
}
