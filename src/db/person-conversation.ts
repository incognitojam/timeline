/**
 * A person conversation: a contact's one-to-one conversations from several
 * sources, read as one stream. Computed when read; nothing is stored.
 *
 * Phone-family sources key a one-to-one chat on the normalised number, so
 * each of the contact's `phone:` identities names one conversation per
 * source. Group chats key on several numbers and never match, except a
 * Google Messages group whose other members have no number: it keys on the
 * one number it has, so its messages are told apart by their participants.
 * Phone backup texts are left out for now: Google Messages holds many of the
 * same texts.
 */
import { isPhoneNumberLike, normalizePhoneNumber, PHONE_IDENTITY_PLATFORM } from "../lib/phone";
import { getContact } from "./contacts";
import { conversationTypeClause } from "./conversation-types";
import { versionCountSelect } from "./conversations";
import { createCursor, parseCursor, transformEvents } from "./events";
import { getIdentitiesForContact } from "./identities";
import type { QueryExecutor } from "./pool";
import type { TimelineEvent } from "./schema";

/** The events each source contributes. */
const MEMBER_EVENTS: Readonly<Record<string, string>> = {
  "google-messages": `${conversationTypeClause("e.")} AND (
    SELECT COUNT(*) FROM json_each(e.raw_data, '$.participants') p
    WHERE json_extract(p.value, '$.is_me') = 0 AND json_extract(p.value, '$.visible') IS NOT 0
  ) <= 1`,
  phone: "e.type LIKE 'call:%'",
};

interface PersonConversationMember {
  source: string;
  sourceAccount: string | null;
  conversationId: string;
}

export interface PersonConversationPage {
  title: string;
  events: TimelineEvent[];
  nextCursor: string | null;
}

/** The `contact:N` key's contact id, or null for any other key. */
export function parsePersonKey(key: string): number | null {
  const match = /^contact:(\d+)$/.exec(key);
  return match ? Number(match[1]) : null;
}

async function getPersonConversationMembers(db: QueryExecutor, contactId: number): Promise<PersonConversationMember[]> {
  const numbers = (await getIdentitiesForContact(db, contactId))
    .filter((identity) => identity.platform === PHONE_IDENTITY_PLATFORM && isPhoneNumberLike(identity.platform_id))
    .map((identity) => normalizePhoneNumber(identity.platform_id));
  if (numbers.length === 0) return [];
  const sources = Object.keys(MEMBER_EVENTS);
  return db.query<PersonConversationMember>(`
    SELECT source, source_account AS sourceAccount, conversation_id AS conversationId
    FROM conversation_summaries
    WHERE source IN (${sources.map(() => "?").join(", ")})
      AND conversation_id IN (${numbers.map(() => "?").join(", ")})
  `, ...sources, ...numbers);
}

/**
 * One page of the contact's person conversation, ordered by (timestamp, id).
 * Each member is read on its own with the page's limit, then merged. Null
 * when there is no such contact.
 */
export async function getPersonConversation(
  db: QueryExecutor,
  options: { contactId: number; limit: number; cursor?: string; order: "asc" | "desc" },
): Promise<PersonConversationPage | null> {
  const contact = await getContact(db, options.contactId);
  if (!contact) return null;
  const members = await getPersonConversationMembers(db, options.contactId);
  const cursor = options.cursor ? parseCursor(options.cursor) : null;
  const dir = options.order === "desc" ? "DESC" : "ASC";
  const op = options.order === "desc" ? "<" : ">";
  // One more than the page, so a full page knows whether anything follows it.
  const take = options.limit + 1;

  const pages = await Promise.all(members.map((member) => {
    const conditions = [
      "e.source = ?",
      member.sourceAccount === null ? "e.source_account IS NULL" : "e.source_account = ?",
      "e.conversation_id = ?",
      MEMBER_EVENTS[member.source],
    ];
    const params: (string | number)[] = [member.source];
    if (member.sourceAccount !== null) params.push(member.sourceAccount);
    params.push(member.conversationId);
    if (cursor) {
      // A row value, so SQLite seeks the index on timestamp rather than reading the member from its start.
      conditions.push(`(e.timestamp, e.id) ${op} (?, ?)`);
      params.push(cursor.timestamp, cursor.id);
    }
    return db.query<TimelineEvent>(`
      SELECT e.*, ${versionCountSelect("e.")} FROM events e
      WHERE ${conditions.join(" AND ")}
      ORDER BY e.timestamp ${dir}, e.id ${dir}
      LIMIT ?
    `, ...params, take);
  }));

  const sign = options.order === "desc" ? -1 : 1;
  const merged = pages.flat().sort((a, b) => sign * (String(a.timestamp).localeCompare(String(b.timestamp)) || a.id - b.id));
  const events = transformEvents(merged.slice(0, options.limit));
  const last = events[events.length - 1];
  return {
    title: contact.display_name,
    events,
    nextCursor: merged.length > options.limit && last ? createCursor(last) : null,
  };
}
