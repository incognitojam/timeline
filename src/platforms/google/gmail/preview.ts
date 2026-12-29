import type { Database } from "bun:sqlite";
import { addressParser, decodeWords, type Mailbox } from "postal-mime";
import { z } from "zod";
import { getAppStateDb, getSyncState } from "../../../db/app-state";
import { decodeEntities } from "../../../ingest/entities";
import { gmailGrant } from "./auth";
import { gmailCache, GMAIL_DAYS, type GmailPreview, type GmailThread } from "./shared/preview";

export const cleanHeader = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, " ").trim();

export function firstDay(now: number) {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - GMAIL_DAYS + 1);
  date.setUTCHours(0, 0, 0, 0);
  return date.toISOString();
}

export const threadRef = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/), historyId: z.string().optional() });
const thread = threadRef.extend({
  messages: z.array(z.object({
    internalDate: z.string().regex(/^\d+$/), labelIds: z.array(z.string()).default([]),
    snippet: z.string().default(""),
    payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })) }),
  })),
});

interface CachedMessage {
  time: string;
  sent: boolean;
  from: Mailbox;
  to: Mailbox[];
  subject: string;
  excerpt: string;
}

export interface CachedThread {
  id: string;
  historyId?: string;
  messages: CachedMessage[];
}

export interface PreviewCache {
  account: string;
  syncedAt: string;
  threads: CachedThread[];
}

export function readCache() {
  return getSyncState<PreviewCache>(getAppStateDb(), gmailCache);
}

export function parseThread(raw: unknown, since: string, now: number, includeAutomated = false): CachedThread {
  const data = thread.parse(raw);
  let historyId = data.historyId;
  const messages: CachedMessage[] = [];
  for (const message of data.messages) {
    const time = new Date(Number(message.internalDate)).toISOString();
    // A reply may arrive after this refresh started. Re-fetch that revision
    // next time instead of treating the partial thread as complete.
    if (Number(message.internalDate) > now) {
      historyId = undefined;
      continue;
    }
    if (time < since ||
      message.labelIds.some(label => ["SPAM", "TRASH", "DRAFT"].includes(label))) continue;
    const headers = message.payload.headers;
    const values = (name: string) => headers.filter(h => h.name.toLowerCase() === name).map(h => h.value);
    if (!includeAutomated && (values("auto-submitted").some(value => value.toLowerCase() !== "no") ||
      values("list-id").length || values("list-unsubscribe").length ||
      values("precedence").some(value => /^(bulk|list|junk)$/i.test(value)))) continue;
    const addresses = (name: string) => values(name).flatMap(value =>
      addressParser(value, { flatten: true }).filter((a): a is Mailbox => !!a.address?.includes("@")));
    const authors = addresses("from");
    // The reader represents one author. Dropping extra From addresses would
    // bypass the hidden-contact check for co-authored mail.
    if (authors.length > 1) return { id: data.id, historyId, messages: [] };
    const from = authors[0];
    if (!from || (!includeAutomated && /^(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer-daemon)[+@]/i.test(from.address))) continue;
    const to = [...addresses("to"), ...addresses("cc"), ...addresses("bcc")];
    messages.push({
      time, sent: message.labelIds.includes("SENT"), from, to,
      subject: decodeWords(values("subject")[0] ?? "").slice(0, 500),
      excerpt: decodeEntities(message.snippet).slice(0, 500),
    });
  }
  messages.sort((a, b) => a.time.localeCompare(b.time));
  return { id: data.id, historyId, messages };
}

// Use only exact, unambiguous email identities. Never create contacts from mail,
// and check visibility at read time so a hide takes effect without another sync.
export function gmailPreview(db: Database, day?: string): GmailPreview {
  const grant = gmailGrant();
  const cache = grant && readCache();
  if (!cache || cache.account !== grant.account) return { syncedAt: null, threads: [] };
  const since = firstDay(Date.now());
  const candidates = cache.threads.map(t => ({ id: t.id, messages: t.messages.filter(m => m.time >= since) }))
    .filter(t => t.messages.some(m => m.sent) && (!day || t.messages.some(m => m.time.startsWith(day))));
  const threads = visibleGmailThreads(db, candidates);
  const latest = (t: GmailThread) => {
    const matches = day ? t.messages.filter(m => m.time.startsWith(day)) : t.messages;
    return matches[matches.length - 1].time;
  };
  threads.sort((a, b) => latest(b).localeCompare(latest(a)));
  return { syncedAt: cache.syncedAt, threads };
}

export function visibleGmailThreads(db: Database, candidates: CachedThread[]): GmailThread[] {
  if (!candidates.length || db.query("SELECT 1 FROM contacts WHERE is_self = 1 AND hidden = 1").get()) return [];
  // SQLite lower() folds ASCII only. Match linked addresses in JS so both
  // sides use the same Unicode case folding, including hidden contacts.
  const contacts = db.query<{ email: string; id: number; name: string; hidden: number }, []>(`
    SELECT i.platform_id AS email, c.id, c.display_name AS name, c.hidden
    FROM identities i INDEXED BY idx_identities_contact JOIN contacts c ON i.contact_id = c.id
    WHERE i.contact_id IS NOT NULL AND instr(i.platform_id, '@') > 0`).all();
  const byEmail = new Map<string, { id: number; name: string | null; hidden: number }>();
  for (const contact of contacts) {
    const email = contact.email.toLowerCase();
    const prior = byEmail.get(email);
    byEmail.set(email, {
      id: contact.id,
      name: prior ? (prior.id === contact.id ? prior.name : null) : contact.name,
      hidden: prior?.hidden || contact.hidden,
    });
  }
  const hidden = (a: Mailbox) => byEmail.get(a.address.toLowerCase())?.hidden;
  const label = (a: Mailbox) => {
    const name = byEmail.get(a.address.toLowerCase())?.name || a.name;
    return name ? `${name} <${a.address}>` : a.address;
  };
  const threads: GmailThread[] = [];
  for (const { id, messages } of candidates) {
    if (messages.some(m => hidden(m.from) || m.to.some(hidden))) continue;
    threads.push({
      id, subject: messages[0].subject,
      messages: messages.map(m => ({
        time: m.time, subject: m.subject, sent: m.sent, from: label(m.from), to: m.to.map(label), excerpt: m.excerpt,
      })),
    });
  }
  return threads;
}
