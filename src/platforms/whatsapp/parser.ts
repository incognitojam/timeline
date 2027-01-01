/**
 * WhatsApp importer: text messages, reactions and one-to-one calls from Android's `msgstore.db`.
 *
 * Each database is a full snapshot, so every import walks every message and
 * `INSERT OR IGNORE` on WhatsApp's own message key identifies existing rows
 * for identity and reaction updates.
 * Table and column names follow WhatsApp-Chat-Exporter's `android_handler.py`
 * (MIT); WhatsApp does not document the schema.
 *
 * CLI Usage:
 *   bun run src/platforms/whatsapp/parser.ts <msgstore.db | msgstore.db.crypt15> <account>
 *   bun run src/platforms/whatsapp/parser.ts --inspect <msgstore.db | msgstore.db.crypt15>
 */
import { Database } from "../../db/sqlite";
import { existsSync } from "node:fs";
import { extractConversationId } from "../../db/conversation-id";
import { formatIdentifier, linkIdentityToContact, upsertIdentities, type UpsertIdentityOptions } from "../../db/identities";
import { onImportComplete } from "../../db/import-hooks";
import { getDb, initDb } from "../../db/schema";
import { PHONE_IDENTITY_PLATFORM } from "../../lib/phone";
import type { ParserResult } from "../../inbox/process";
import { backupKey, decryptCrypt15 } from "./crypt15";
import { completeMacMessage, matchesMacMessage, mergeLidCopy, saveVersion } from "./message-reconciliation";
import { EMOJI, type MacReactions, macReactions, reactionChange, type ReactionSnapshot, validTimestamp } from "./reactions";
import { phoneNumberFromJid } from "./shared/jid";

export const EVENT_SOURCE = "whatsapp";

/** Message and call columns. Reactions and edits have their own optional tables. */
export const REQUIRED_COLUMNS = {
  message: ["_id", "chat_row_id", "from_me", "key_id", "sender_jid_row_id", "timestamp", "text_data", "message_type", "status"],
  chat: ["_id", "jid_row_id", "subject", "ephemeral_expiration"],
  jid: ["_id", "raw_string"],
  jid_map: ["lid_row_id", "jid_row_id"],
  /** A row for each message sent while disappearing messages were on. */
  message_ephemeral: ["message_row_id"],
  message_call_log: ["message_row_id", "call_log_row_id"],
  call_log: ["_id", "jid_row_id", "from_me", "timestamp", "duration", "video_call", "group_jid_row_id", "call_type"],
} as const satisfies Record<string, readonly string[]>;

// ALEAPP's whatsAppExtended.py and Belkasoft's Android WhatsApp analysis
// document the type 56 join. Require the expiry fields before using it.
export const REACTION_COLUMNS = {
  message_add_on: ["_id", "chat_row_id", "from_me", "sender_jid_row_id", "parent_message_row_id", "timestamp", "message_add_on_type", "expiry_duration_in_secs", "expiry_timestamp", "expiry_type"],
  message_add_on_reaction: ["message_add_on_row_id", "reaction"],
} as const;

export const EDIT_COLUMNS = ["message_row_id", "original_key_id"] as const;

export const TEXT_MESSAGE_TYPE = 0;
export const CALL_MESSAGE_TYPE = 90;
/** `message.status` of system rows (joins, renames, security-code changes). */
export const SYSTEM_STATUS = 6;
/**
 * Non-text `message_type` codes public references name; skipped by name. Any
 * other code counts as unknown. 1, 2, 5, 15 and 20 come from
 * WhatsApp-Chat-Exporter; 3, 4, 7, 9 and 16 from Belkasoft's and The Binary
 * Hick's write-ups of the Android schema, which agree. An image's caption is
 * in `text_data` (WhatsApp-Chat-Exporter), so media captions are left for the
 * media slice rather than imported as bare text.
 */
export const SKIPPED_MESSAGE_TYPES: Readonly<Record<number, string>> = {
  1: "image",
  2: "audio",
  3: "video",
  4: "contact-card",
  5: "location",
  7: "system",
  9: "document",
  15: "deleted",
  16: "live-location",
  20: "sticker",
};

/** Older message-only backups can lack both tables. A partial call schema is an error. */
function hasCallTables(db: Database): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('message_call_log', 'call_log')").get();
}

export function tableColumns(db: Database, table: string): string[] {
  return db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(table).map((row) => row.name);
}

/** Required columns the database lacks, as `table.column`. */
export function missingColumns(db: Database): string[] {
  const missing: string[] = [];
  const calls = hasCallTables(db);
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    if (!calls && (table === "message_call_log" || table === "call_log")) continue;
    const present = tableColumns(db, table);
    for (const column of columns) if (!present.includes(column)) missing.push(`${table}.${column}`);
  }
  return missing;
}

export function assertSupportedSchema(db: Database): void {
  const missing = missingColumns(db);
  if (missing.length > 0) {
    throw new Error(`Unsupported WhatsApp database: missing ${missing.join(", ")}`);
  }
}

/**
 * The database's shape and nothing else: user_version, then each table's row
 * count and column names. No row content is read.
 */
export function inspectMsgstore(db: Database): string {
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  const lines = [`user_version: ${user_version}`];
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  for (const { name } of tables) {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    try {
      const { n } = db.query(`SELECT count(*) AS n FROM ${quoted}`).get() as { n: number };
      const columns = tableColumns(db, name);
      lines.push(`${name} (${n} rows): ${columns.join(", ")}`);
    } catch {
      // Virtual tables whose module this SQLite lacks can't be read. The error
      // text is left out: it can quote the table's definition.
      lines.push(`${name}: unreadable`);
    }
  }
  const missing = missingColumns(db);
  lines.push(`missing for import: ${missing.length > 0 ? missing.join(", ") : "none"}`);
  return lines.join("\n");
}

export interface ImportOptions {
  /** Stored as source_account and used as the owner's phone identity, as the other phone sources do. */
  sourceAccount: string;
  importBatch: string;
}

export interface ImportStats {
  imported: number;
  /** Calls newly available for matching recordings, including newly resolved LIDs. */
  callsAvailable: number;
  /** Already imported from an earlier snapshot, unchanged. */
  existing: number;
  /** Existing events completed from backup, rekeyed, resolved to a number or given newer reactions. */
  updated: number;
  unsupportedReactionSchema?: true;
  identities: number;
  /** LIDs whose number the stored mappings disagree on. Messages that need one are skipped as `lid-disputed`. */
  disputedLids: number;
  /** Rows not imported, by reason (`type:image`, `type:unknown:<code>`, `chat:broadcast`, …). */
  notImported: Record<string, number>;
}

interface MessageRow {
  from_me: number | null;
  key_id: string | null;
  timestamp: number | null;
  text_data: unknown;
  message_type: number | null;
  status: number | null;
  chat_jid: string | null;
  chat_subject: string | null;
  chat_expiration: unknown;
  sender_jid: string | null;
  disappearing: number;
  call_seconds?: number | null;
  video_call?: number | null;
}

type MessageRecord = MessageRow & { _id: number; edit_key_id?: string | null; macReactions?: MacReactions };
export type MacMessage = Omit<MessageRecord, "chat_expiration" | "disappearing"> & {
  session_type: 0 | 1;
  fresh: 0 | 1;
  recent: 0 | 1;
  deleted: 0 | 1;
  receipt?: unknown;
};

/** A JID with whichever of its phone and LID forms are known. */
interface Resolved {
  jid: string;
  phoneJid: string | null;
  lidJid: string | null;
  /** A LID whose number backups disagree on: who it is can't be told. */
  disputed?: true;
}

/**
 * The account's LID ↔ number mappings. Every pair a database has shown is
 * stored, since a later database can drop one or contradict it (after a number
 * change, say). A LID resolves to a number only when that is the LID's only
 * number and the number's only LID; otherwise it is disputed and never
 * resolves. Pairs are never removed, so once a LID resolves it can only
 * become disputed, never resolve to another number.
 */
export class JidMap {
  private readonly lidToPhone = new Map<string, string>();
  private readonly phoneToLid = new Map<string, string>();
  private readonly disputed = new Set<string>();
  private readonly phonesOf = new Map<string, Set<string>>();
  private readonly lidsOf = new Map<string, Set<string>>();

  constructor(pairs: readonly { lid_jid: string; phone_jid: string }[]) {
    const { phonesOf, lidsOf } = this;
    for (const { lid_jid: lid, phone_jid: phone } of pairs) {
      if (!phonesOf.has(lid)) phonesOf.set(lid, new Set());
      if (!lidsOf.has(phone)) lidsOf.set(phone, new Set());
      phonesOf.get(lid)?.add(phone);
      lidsOf.get(phone)?.add(lid);
    }
    for (const [lid, phones] of phonesOf) {
      const phone = phones.size === 1 ? [...phones][0] : undefined;
      if (phone && lidsOf.get(phone)?.size === 1) {
        this.lidToPhone.set(lid, phone);
        this.phoneToLid.set(phone, lid);
      } else {
        this.disputed.add(lid);
      }
    }
  }

  get hasMappings(): boolean {
    return this.lidToPhone.size > 0;
  }

  /** The number a LID resolves to, if it does. */
  phoneOf(lid: string | null): string | undefined {
    return lid === null ? undefined : this.lidToPhone.get(lid);
  }

  get disputedCount(): number {
    return this.disputed.size;
  }

  /** Each disputed LID of this number with another number it was mapped to: where an earlier import may have stored that LID's messages. */
  otherNumbersOf(phoneJid: string): { lid: string; phone: string }[] {
    const others: { lid: string; phone: string }[] = [];
    for (const lid of this.lidsOf.get(phoneJid) ?? []) {
      if (!this.disputed.has(lid)) continue;
      for (const phone of this.phonesOf.get(lid) ?? []) if (phone !== phoneJid) others.push({ lid, phone });
    }
    return others;
  }

  resolve(jid: string | null): Resolved | null {
    if (jid === null) return null;
    if (this.disputed.has(jid)) return { jid, phoneJid: null, lidJid: jid, disputed: true };
    if (LID.test(jid)) return { jid, phoneJid: this.lidToPhone.get(jid) ?? null, lidJid: jid };
    if (phoneNumberFromJid(jid)) return { jid, phoneJid: jid, lidJid: this.phoneToLid.get(jid) ?? null };
    return { jid, phoneJid: null, lidJid: null };
  }
}

const LID = /^\d+@lid$/;

interface Party {
  identifier: string;
  identity: UpsertIdentityOptions;
  label: string;
}

/** A person by their number when the phone knows it, else by their LID. */
function partyFor(resolved: Resolved | null): Party | null {
  const phone = phoneNumberFromJid(resolved?.phoneJid);
  if (phone) {
    return {
      identifier: formatIdentifier(PHONE_IDENTITY_PLATFORM, phone),
      identity: { platform: PHONE_IDENTITY_PLATFORM, platformId: phone },
      label: phone,
    };
  }
  if (!resolved?.lidJid) return null;
  const platformId = `lid:${resolved.lidJid.slice(0, -"@lid".length)}`;
  return {
    identifier: formatIdentifier(EVENT_SOURCE, platformId),
    identity: { platform: EVENT_SOURCE, platformId },
    label: resolved.lidJid,
  };
}

/** One-to-one chats are keyed by a phone or LID JID, groups by `@g.us`; anything else (statuses, Channels, broadcast lists) is left out. */
function chatKind(jid: string): "dm" | "group" | null {
  if (jid.endsWith("@g.us")) return "group";
  if (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid")) return "dm";
  return null;
}

/**
 * `status@broadcast` and broadcast lists → `broadcast`, Channels → `newsletter`.
 * Anything else is `other`: the reason is stored in the import's metadata, so
 * it never carries text from the database.
 */
function leftOutChat(jid: string): string {
  if (jid.endsWith("@broadcast")) return "broadcast";
  if (jid.endsWith("@newsletter")) return "newsletter";
  return "other";
}

/** Why a row's chat, or its place in it, keeps it out, or null when neither does. */
function chatSkipReason(row: MessageRow): string | null {
  if (row.chat_jid === null) return "no-chat";
  const kind = chatKind(row.chat_jid);
  if (!kind) return `chat:${leftOutChat(row.chat_jid)}`;
  const disappearing = disappearingReason(row);
  if (disappearing) return disappearing;
  if (row.status === SYSTEM_STATUS && row.message_type !== CALL_MESSAGE_TYPE) return "system";
  return null;
}

/**
 * The owner chose not to keep what senders meant to disappear: nothing from a
 * chat with the timer on now, nor any message sent while it was on. A timer
 * that isn't 0, NULL or a positive number of seconds is not understood, so
 * its chat is left out rather than imported.
 */
function disappearingReason(row: MessageRow): string | null {
  return timerReason(row.chat_expiration) ?? (row.disappearing ? "disappearing:message" : null);
}

function timerReason(timer: unknown): string | null {
  if (timer !== null && timer !== 0) {
    return typeof timer === "number" && Number.isSafeInteger(timer) && timer > 0 ? "disappearing:chat" : "disappearing:invalid";
  }
  return null;
}

// A group reactor may be a hidden contact outside the message's people list.
// Store only the emoji and the latest change time, never reactor identifiers.
function readReactions(db: Database, jids: JidMap): Map<number, ReactionSnapshot> | null {
  const byMessage = new Map<number, ReactionSnapshot>();
  const reactions = tableColumns(db, "message_add_on_reaction");
  if (reactions.length === 0) return byMessage;
  const addons = tableColumns(db, "message_add_on");
  if (
    !REACTION_COLUMNS.message_add_on.every((name) => addons.includes(name)) ||
    !REACTION_COLUMNS.message_add_on_reaction.every((name) => reactions.includes(name))
  ) return null;

  type Row = { parent: number; timestamp: number; reaction: unknown; from_me: number; chat: string; sender: unknown };
  const rows = db.query<Row, []>(`
    SELECT m._id AS parent, a.timestamp, r.reaction, a.from_me,
      chat_jid.raw_string AS chat, sender.raw_string AS sender
    FROM message_add_on_reaction r
    JOIN message_add_on a ON a._id = r.message_add_on_row_id
    JOIN message m ON m._id = a.parent_message_row_id AND m.chat_row_id = a.chat_row_id
    JOIN chat c ON c._id = m.chat_row_id
    JOIN jid chat_jid ON chat_jid._id = c.jid_row_id
    LEFT JOIN jid sender ON sender._id = a.sender_jid_row_id AND a.sender_jid_row_id > 0
      AND typeof(a.sender_jid_row_id) = 'integer'
    WHERE a.message_add_on_type = 56 AND a.from_me IN (0, 1) AND m.message_type = ${TEXT_MESSAGE_TYPE}
      AND coalesce(a.expiry_duration_in_secs, 0) = 0 AND coalesce(a.expiry_timestamp, 0) = 0 AND coalesce(a.expiry_type, 0) = 0
    ORDER BY m._id, a.timestamp DESC, a._id DESC
  `);
  // Only incoming group reactions need a sender. Both sides of a DM and
  // the owner in groups can have sender row -1.
  const reactor = (row: Row) => {
    if (row.from_me) return "owner";
    if (typeof row.chat !== "string") return null;
    if (chatKind(row.chat) === "dm") return "peer";
    if (typeof row.sender !== "string") return null;
    const resolved = jids.resolve(row.sender);
    return !resolved || resolved.disputed ? null : resolved.phoneJid ?? resolved.lidJid;
  };
  // The newest change wins, including removal under a different alias.
  const seen = new Set<string>();
  let previous: number | undefined;
  for (const row of rows.iterate()) {
    const { parent, timestamp, reaction } = row;
    if (previous !== parent) {
      seen.clear();
      previous = parent;
    }
    const actor = reactor(row);
    if (!actor || seen.has(actor)) continue;
    seen.add(actor);
    if (!validTimestamp(timestamp) || typeof reaction !== "string" || (reaction !== "" && !EMOJI.test(reaction))) continue;
    const snapshot = byMessage.get(parent) ?? { reactions: [], reactions_timestamp: timestamp };
    if (reaction) snapshot.reactions.push(reaction);
    byMessage.set(parent, snapshot);
  }
  for (const snapshot of byMessage.values()) snapshot.reactions.reverse();
  return byMessage;
}

function callSkipReason(row: MessageRow): string | null {
  if (!row.chat_jid || chatKind(row.chat_jid) !== "dm" || row.call_seconds == null) return "call:no-direct-log";
  if (!Number.isSafeInteger(row.call_seconds) || row.call_seconds < 0) return "call:invalid-duration";
  if (row.call_seconds === 0) return "call:unanswered";
  if (row.timestamp == null || !validTimestamp(row.timestamp + row.call_seconds * 1000)) return "call:invalid-duration";
  return null;
}

/** Why a row is skipped, or null when it can be imported. */
function skipReason(row: MessageRow): string | null {
  const chatReason = chatSkipReason(row);
  if (chatReason) return chatReason;
  if (typeof row.key_id !== "string" || row.key_id === "") return "no-key";
  if (row.from_me !== 0 && row.from_me !== 1) return "invalid-direction";
  if (!validTimestamp(row.timestamp)) return "invalid-timestamp";
  if (row.message_type === CALL_MESSAGE_TYPE) {
    return callSkipReason(row);
  }
  if (row.message_type !== TEXT_MESSAGE_TYPE) {
    if (typeof row.message_type !== "number" || !Number.isSafeInteger(row.message_type)) return "type:invalid";
    const named = SKIPPED_MESSAGE_TYPES[row.message_type];
    return named ? `type:${named}` : `type:unknown:${row.message_type}`;
  }
  if (typeof row.text_data !== "string" || row.text_data.trim() === "") return "no-text";
  return null;
}

interface MessageEvent {
  sourceId: string;
  type: string;
  timestamp: string;
  title: string;
  content: string;
  durationMs: number | null;
  endTimestamp: string | null;
  people: string[];
  parties: Party[];
  rawData: {
    chat_jid: string;
    chat_lid_jid: string | null;
    chat_phone_jid: string | null;
    sender_jid: string | null;
    sender_phone_jid: string | null;
    sender_lid_jid: string | null;
    from_me: number | null;
    key_id: string | null;
    timestamp: number | null;
  } & Record<string, unknown>;
  conversationId: string;
}

/** The forms of a chat or sender stored with each event, so a later import can resolve a LID an older snapshot can't. */
function forms<P extends "chat" | "sender">(prefix: P, resolved: Resolved | null) {
  return {
    [`${prefix}_lid_jid`]: resolved?.lidJid ?? null,
    [`${prefix}_phone_jid`]: resolved?.phoneJid ?? null,
  } as Record<`${P}_lid_jid` | `${P}_phone_jid`, string | null>;
}

/** The sender first, then the owner, then the chat's other person when the owner sent it. */
function participants(chat: Party | null, sender: Party | null, owner: string): { people: string[]; parties: Party[] } {
  return {
    people: sender ? [sender.identifier, owner] : [owner, ...(chat ? [chat.identifier] : [])],
    parties: [chat, sender].filter((party): party is Party => party !== null),
  };
}

function messageDetails(row: MessageRow, kind: "dm" | "group" | null) {
  if (row.message_type !== CALL_MESSAGE_TYPE) {
    return { type: `message:${kind}`, content: row.text_data as string, durationMs: null, endTimestamp: null };
  }
  const seconds = row.call_seconds;
  if (seconds == null || row.timestamp == null) throw new Error("Missing WhatsApp call interval");
  const durationMs = seconds * 1000;
  return {
    type: "message:dm:call",
    content: `${Math.floor(seconds / 60)}m ${seconds % 60}s call`,
    durationMs,
    endTimestamp: new Date(row.timestamp + durationMs).toISOString(),
  };
}

/** The event a row becomes, or why it is not imported. */
function toEvent(row: MessageRow, owner: string, jids: JidMap): MessageEvent | string {
  const reason = skipReason(row);
  if (reason) return reason;
  const chatJid = row.chat_jid as string;
  const kind = chatKind(chatJid);
  const fromMe = row.from_me === 1;
  const chatResolved = kind === "dm" ? jids.resolve(chatJid) : null;
  const chat = partyFor(chatResolved);
  if (kind === "dm" && !chat) return "unsupported-jid";
  const senderResolved = kind === "group" && !fromMe ? jids.resolve(row.sender_jid) : null;
  if (chatResolved?.disputed || senderResolved?.disputed) return "lid-disputed";
  // In a group the sender is on the row; in a one-to-one chat it is the chat.
  const sender = fromMe ? null : kind === "group" ? partyFor(senderResolved) : chat;
  if (!fromMe && !sender) return "no-sender";

  const details = messageDetails(row, kind);
  const rawData = {
    key_id: row.key_id,
    from_me: row.from_me,
    timestamp: row.timestamp,
    text_data: row.text_data,
    message_type: row.message_type,
    status: row.status,
    ...(details.durationMs !== null && { call_seconds: row.call_seconds, video_call: row.video_call }),
    chat_jid: chatJid,
    ...forms("chat", chatResolved),
    chat_subject: row.chat_subject,
    sender_jid: row.sender_jid,
    ...forms("sender", senderResolved),
  };
  const conversationId = extractConversationId(EVENT_SOURCE, rawData);
  if (!conversationId) throw new Error("No conversation id for a WhatsApp chat");
  // WhatsApp keys a message by chat, direction and id, but one chat can appear
  // as its number in one snapshot and its LID in the next. Keying on the
  // conversation id, the number whenever it is known, keeps one message one event.
  return {
    sourceId: messageId(conversationId, row.from_me, row.key_id),
    ...details,
    timestamp: new Date(row.timestamp as number).toISOString(),
    title: chat ? chat.label : row.chat_subject?.trim() || chatJid,
    ...participants(chat, sender, owner),
    rawData,
    conversationId,
  };
}

function messageId(chat: string | null, direction: number | null, key: string | null) {
  return `${chat}:${direction}:${key}`;
}

// Use the chat message for identity, deduplication and disappearing-message
// rules. A group call can name an individual in the log, even in a DM.
function messagesSql(db: Database): string {
  const calls = hasCallTables(db);
  const columns = tableColumns(db, "message_edit_info");
  const edits = EDIT_COLUMNS.every(column => columns.includes(column));
  // Android changes the key on edit. The Mac and earlier backups keep the sent key.
  return `
  SELECT m._id, m.from_me, m.timestamp, m.text_data, m.message_type, m.status,
    ${edits ? `coalesce(e.original_key_id, m.key_id) AS key_id,
      CASE WHEN e.original_key_id <> m.key_id THEN m.key_id END AS edit_key_id` : "m.key_id"},
    chat_jid.raw_string AS chat_jid, c.subject AS chat_subject, c.ephemeral_expiration AS chat_expiration,
    sender_jid.raw_string AS sender_jid,
    m._id IN (SELECT message_row_id FROM message_ephemeral) AS disappearing
    ${calls ? ", l.duration AS call_seconds, l.video_call" : ""}
  FROM message m
  ${edits ? `LEFT JOIN (
    SELECT message_row_id, min(original_key_id) AS original_key_id FROM message_edit_info
    WHERE typeof(original_key_id) = 'text' AND trim(original_key_id) <> ''
    GROUP BY message_row_id HAVING count(DISTINCT original_key_id) = 1
  ) e ON e.message_row_id = m._id AND m.message_type = ${TEXT_MESSAGE_TYPE}` : ""}
  LEFT JOIN chat c ON c._id = m.chat_row_id
  LEFT JOIN jid chat_jid ON chat_jid._id = c.jid_row_id
  LEFT JOIN jid sender_jid ON sender_jid._id = m.sender_jid_row_id
  ${calls ? `LEFT JOIN message_call_log link ON link.message_row_id = m._id AND m.message_type = ${CALL_MESSAGE_TYPE}
  LEFT JOIN call_log l ON l._id = link.call_log_row_id AND l.jid_row_id = c.jid_row_id
    AND l.timestamp = m.timestamp AND l.from_me = m.from_me AND l.call_type = 0 AND l.group_jid_row_id = 0` : ""}
  `;
}

/**
 * Store the snapshot's LID ↔ number pairs for the account, then resolve them
 * together with every pair stored before, so nothing is moved on a mapping
 * that the evidence as a whole contradicts.
 */
function learnMappings(db: Database, msgstore: Database, account: string): JidMap {
  const insert = db.prepare("INSERT OR IGNORE INTO whatsapp_lid_map (source_account, lid_jid, phone_jid) VALUES (?, ?, ?)");
  const pairs = msgstore.query(`
    SELECT lid.raw_string AS lid, phone.raw_string AS phone FROM jid_map map
    JOIN jid lid ON lid._id = map.lid_row_id
    JOIN jid phone ON phone._id = map.jid_row_id
  `).all() as { lid: unknown; phone: unknown }[];
  for (const { lid, phone } of pairs) {
    if (typeof lid === "string" && LID.test(lid) && typeof phone === "string" && phoneNumberFromJid(phone)) insert.run(account, lid, phone);
  }
  return storedMappings(db, account);
}

function storedMappings(db: Database, account: string): JidMap {
  const stored = db
    .query("SELECT lid_jid, phone_jid FROM whatsapp_lid_map WHERE source_account = ?")
    .all(account) as { lid_jid: string; phone_jid: string }[];
  return new JidMap(stored);
}

/**
 * Stored events whose chat or sender was an unmapped LID that now resolves,
 * moved to the number whether or not this snapshot still holds the message. A
 * one-to-one message takes the number's source_id; if a snapshot that knew
 * only the number already stored it there, the LID copy is dropped. Only ids
 * are collected up front, so memory doesn't grow with message history.
 */
function upgradeStoredEvents(
  db: Database,
  account: string,
  owner: string,
  jids: JidMap,
  identities: Map<string, UpsertIdentityOptions>,
  stats: ImportStats,
  keepContact: (person: string, event: MessageEvent) => void,
): void {
  if (!jids.hasMappings) return;
  const stale = (jid: string | null, phone: string | null) => {
    const resolved = jids.phoneOf(jid);
    return resolved !== undefined && resolved !== phone;
  };
  const ids: number[] = [];
  const stored = db.query(`
    SELECT id, raw_data->>'$.chat_jid' AS chat, raw_data->>'$.chat_phone_jid' AS chat_phone,
      raw_data->>'$.sender_jid' AS sender, raw_data->>'$.sender_phone_jid' AS sender_phone
    FROM events WHERE source = ? AND source_account = ?
  `);
  type Forms = { id: number; chat: string | null; chat_phone: string | null; sender: string | null; sender_phone: string | null };
  for (const row of stored.iterate(EVENT_SOURCE, account) as IterableIterator<Forms>) {
    if (stale(row.chat, row.chat_phone) || stale(row.sender, row.sender_phone)) ids.push(row.id);
  }
  const read = db.prepare("SELECT raw_data, people->>(raw_data->>'$.from_me') AS person FROM events WHERE id = ?");
  const move = db.prepare("UPDATE OR IGNORE events SET source_id = ?, title = ?, people = ?, raw_data = ?, conversation_id = ? WHERE id = ?");
  const drop = db.prepare("DELETE FROM events WHERE id = ?");
  for (const id of ids) {
    const { raw_data, person } = read.get(id) as { raw_data: string; person: string };
    const raw = JSON.parse(raw_data) as MessageRow;
    const event = toEvent({ ...raw, chat_expiration: 0, disappearing: 0 }, owner, jids);
    if (typeof event === "string") continue;
    for (const party of event.parties) identities.set(party.identifier, party.identity);
    const people = JSON.stringify(event.people);
    const updated = JSON.stringify({ ...raw, ...event.rawData });
    if (move.run(event.sourceId, event.title, people, updated, event.conversationId, id).changes === 0) {
      if (!mergeLidCopy(db, account, event.sourceId, id, updated, people, event.title)) continue;
      drop.run(id);
    }
    keepContact(person, event);
    stats.updated++;
    if (event.durationMs !== null) stats.callsAvailable++;
  }
}

/** `+447700900000`, the label the phone and google-messages sources use. The value is never echoed: it is a phone number. */
export function normaliseAccount(account: string): string {
  const trimmed = account.trim();
  if (!/^\+\d{7,15}$/.test(trimmed)) {
    throw new Error("WhatsApp account must be the owner's number as + and digits, like +447700900000, as the phone and google-messages sources use");
  }
  return trimmed;
}

export function importMsgstore(db: Database, msgstore: Database, options: ImportOptions): ImportStats {
  assertSupportedSchema(msgstore);
  const rows = msgstore.query<MessageRecord, []>(messagesSql(msgstore)).iterate();
  return storeMessages(db, options, rows, { msgstore });
}

// Never retain the contents of disappearing messages. Even with the timer
// off today, an older message on the Mac can be marked ephemeral on Android.
function keyDigest(row: MessageRow | MacMessage, chat: string | null): string {
  return Bun.SHA256.hash(JSON.stringify([chat, row.from_me, row.key_id]), "hex");
}

function recordBackupState(db: Database, msgstore: Database, account: string, jids: JidMap, excluded: string[]) {
  const chats = new Map<string, boolean>();
  for (const row of msgstore.query<{ jid: string; chat_expiration: unknown }, []>(`
    SELECT j.raw_string AS jid, c.ephemeral_expiration AS chat_expiration
    FROM chat c JOIN jid j ON j._id = c.jid_row_id
  `).iterate()) {
    if (typeof row.jid !== "string" || !chatKind(row.jid)) continue;
    const chat = jids.phoneOf(row.jid) ?? row.jid;
    chats.set(chat, chats.get(chat) !== false && !timerReason(row.chat_expiration));
  }
  db.prepare(`
    INSERT INTO whatsapp_backup_state (source_account, revision, chats, disappearing_keys) VALUES (?, 1, ?, ?)
    ON CONFLICT(source_account) DO UPDATE SET revision = revision + 1,
      chats = excluded.chats, disappearing_keys = (
        SELECT json_group_array(value) FROM (
          SELECT value FROM json_each(whatsapp_backup_state.disappearing_keys)
          UNION SELECT value FROM json_each(excluded.disappearing_keys)
        )
      )
  `).run(account, JSON.stringify([...chats]), JSON.stringify(excluded));
}

type MacChange = {
  id: number;
  raw_data: string;
  deleted: boolean;
  text?: string;
  reactions?: Partial<MacReactions>;
};

function wasDisappearing(excluded: Set<string>, row: MacMessage, chat: Resolved | null) {
  if (!excluded.size) return false;
  return [chat?.phoneJid ?? row.chat_jid, chat?.lidJid].some(jid => jid && excluded.has(keyDigest(row, jid)));
}

function macIdentity(row: MacMessage, owner: string, jids: JidMap) {
  if (!row.deleted) return toEvent({ ...row, chat_expiration: 0, disappearing: 0 }, owner, jids);
  // A deleted row may no longer have a sender or any text.
  const chat = jids.resolve(row.chat_jid);
  const sender = jids.resolve(row.sender_jid);
  if (chat?.disputed || sender?.disputed) return "lid-disputed";
  if (typeof row.key_id !== "string" || !row.key_id) return "no-key";
  if (row.from_me !== 0 && row.from_me !== 1) return "invalid-direction";
  const id = extractConversationId(EVENT_SOURCE, { chat_jid: row.chat_jid, ...forms("chat", chat) });
  return id ? { sourceId: messageId(id, row.from_me, row.key_id), rawData: forms("sender", sender) } : "unsupported-jid";
}

export function planMacMessages(db: Database, rows: MacMessage[], account: string) {
  const jids = storedMappings(db, account);
  const state = db.query<{ revision: number; chats: string; disappearing_keys: string }, [string]>(
    "SELECT revision, chats, disappearing_keys FROM whatsapp_backup_state WHERE source_account = ?",
  ).get(account);
  const chats = new Map<string, boolean>(state ? JSON.parse(state.chats) : []);
  const excluded = new Set<string>(state ? JSON.parse(state.disappearing_keys) : []);
  const waiting: number[] = [];
  const get = db.prepare<{ id: number; content: string; raw_data: string; deleted: string | null }, [string, string]>(`
    SELECT id, content, raw_data, source_deleted_observed_at AS deleted FROM events
    WHERE source = 'whatsapp' AND source_account = ? AND source_id = ? AND type IN ('message:dm', 'message:group')
  `);
  const updates: MacChange[] = [];
  const inserts: MessageRecord[] = [];
  let unsupportedReactionSchema = false;
  type Candidate = { row: MacMessage; sender: Pick<MessageEvent["rawData"], "sender_lid_jid" | "sender_phone_jid"> };
  const latest = new Map<string, Candidate>();
  const deleted = new Set<string>();
  function choose(row: MacMessage, sourceId: string, sender: Candidate["sender"]) {
    if (row.deleted) deleted.add(sourceId);
    if ((latest.get(sourceId)?.row._id ?? -1) < row._id) latest.set(sourceId, { row, sender });
  }
  function consider({ row, sender }: Candidate, sourceId: string) {
    const stored = get.get(account, sourceId);
    if (stored ? (stored.deleted || !row.recent) : (!row.fresh || deleted.has(sourceId))) return;
    const raw = stored && JSON.parse(stored.raw_data);
    if (stored && !matchesMacMessage(raw, { ...sender, timestamp: row.timestamp }, row.session_type === 1 && !row.from_me)) return;
    if (row.deleted && stored) {
      updates.push({ ...stored, deleted: true });
      return;
    }
    const snapshot = macReactions(row.receipt);
    if (snapshot === null || (!snapshot && raw?.reactions)) unsupportedReactionSchema = true;
    if (!stored) {
      inserts.push({ ...row, chat_expiration: 0, disappearing: 0, macReactions: snapshot ?? undefined });
      return;
    }
    const text = row.text_data !== stored.content ? row.text_data as string : undefined;
    const reactions = reactionChange(raw, snapshot);
    if (text || reactions) updates.push({ ...stored, deleted: false, text, reactions });
  }

  const notImported: Record<string, number> = {};
  const skip = (row: MacMessage, reason: string) => {
    if (row.fresh) notImported[reason] = (notImported[reason] ?? 0) + 1;
  };
  const owner = formatIdentifier(PHONE_IDENTITY_PLATFORM, account);
  for (const row of rows) {
    if (typeof row.chat_jid !== "string" || chatKind(row.chat_jid) !== (row.session_type === 1 ? "group" : "dm")) continue;
    const chat = jids.resolve(row.chat_jid);
    const allowed = chats.get(chat?.phoneJid ?? row.chat_jid);
    if (allowed === undefined) {
      if (row.fresh && !row.deleted) waiting.push(row._id);
    } else if (!allowed) skip(row, "disappearing:chat");
    else if (wasDisappearing(excluded, row, chat)) skip(row, "disappearing:message");
    else {
      const event = macIdentity(row, owner, jids);
      if (typeof event === "string") skip(row, event);
      else choose(row, event.sourceId, event.rawData);
    }
  }
  latest.forEach(consider);
  return { inserts, updates, waiting, revision: state?.revision ?? 0, jids, notImported, unsupportedReactionSchema };
}

function applyMacChanges(db: Database, updates: MacChange[]) {
  const observed = new Date().toISOString();
  for (const { id, raw_data, deleted, text, reactions } of updates) {
    if (deleted) {
      db.query("UPDATE events SET source_deleted_observed_at = ? WHERE id = ?").run(observed, id);
      continue;
    }
    const raw = JSON.parse(raw_data);
    if (text) {
      saveVersion(db, id, raw_data);
      raw.text_data = text;
    }
    if (reactions) Object.assign(raw, reactions);
    db.query("UPDATE events SET content = ?, raw_data = ? WHERE id = ?").run(raw.text_data, JSON.stringify(raw), id);
  }
}

export function importMacMessages(db: Database, rows: MacMessage[], options: ImportOptions) {
  return db.transaction(() => {
    const account = normaliseAccount(options.sourceAccount);
    const plan = planMacMessages(db, rows, account);
    const stats = storeMessages(db, options, plan.inserts, { jids: plan.jids });
    applyMacChanges(db, plan.updates);
    stats.updated = plan.updates.length;
    Object.assign(stats.notImported, plan.notImported);
    if (plan.unsupportedReactionSchema) stats.unsupportedReactionSchema = true;
    return { stats, waiting: plan.waiting, revision: plan.revision };
  }).immediate();
}

function storeMessages(db: Database, options: ImportOptions, rows: Iterable<MessageRecord>, input: { msgstore: Database } | { jids: JidMap }): ImportStats {
  const msgstore = "msgstore" in input ? input.msgstore : null;
  const account = normaliseAccount(options.sourceAccount);
  const stats: ImportStats = { imported: 0, callsAvailable: 0, existing: 0, updated: 0, identities: 0, disputedLids: 0, notImported: {} };
  const identities = new Map<string, UpsertIdentityOptions>();
  const owner = formatIdentifier(PHONE_IDENTITY_PLATFORM, account);
  identities.set(owner, { platform: PHONE_IDENTITY_PLATFORM, platformId: account });
  const insert = db.prepare(`
    INSERT OR IGNORE INTO events (
      source, source_id, source_account, type, timestamp,
      title, content, people, raw_data, import_batch, conversation_id, duration_ms, end_timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Even an older snapshot can supply a sender's number without a LID
  // mapping. Patch only identity fields so it cannot roll back newer
  // reactions or replace the original message and group subject.
  const reconcile = db.prepare(`
    UPDATE events SET people = ?, raw_data = json_set(raw_data,
      '$.sender_jid', ?, '$.sender_phone_jid', ?, '$.sender_lid_jid', coalesce(?, raw_data->>'$.sender_lid_jid'),
      '$.chat_phone_jid', ?)
    WHERE source = ? AND source_id = ? AND source_account = ? AND type = ?
      AND raw_data->>'$.timestamp' = ?
      AND ((raw_data->>'$.chat_phone_jid' IS NULL AND ? IS NOT NULL)
        OR (raw_data->>'$.sender_phone_jid' IS NULL AND ? IS NOT NULL))
  `);
  // A missing add-on is not evidence of removal. Only a newer snapshot of
  // this message's reactions may replace its counts, including an empty set.
  const reactionTarget = db.prepare<{ id: number; raw_data: string }, [string, string, string, number | null, string]>(`
    SELECT id, raw_data FROM events
    WHERE source = 'whatsapp' AND source_id = ? AND source_account = ? AND type = ?
      AND raw_data->>'$.timestamp' = ? AND people->>'$[0]' = ?
  `);
  const enrich = (event: MessageEvent, snapshot: ReactionSnapshot) => {
    const target = reactionTarget.get(event.sourceId, account, event.type, event.rawData.timestamp, event.people[0]);
    const patch = target && reactionChange(JSON.parse(target.raw_data), snapshot);
    if (!patch) return false;
    db.query("UPDATE events SET raw_data = json_patch(raw_data, ?) WHERE id = ?").run(JSON.stringify(patch), target.id);
    return true;
  };
  const notImported = (reason: string) => {
    stats.notImported[reason] = (stats.notImported[reason] ?? 0) + 1;
  };

  db.transaction(() => {
    const jids = "jids" in input ? input.jids : learnMappings(db, input.msgstore, account);
    const reactions = msgstore ? readReactions(msgstore, jids) : undefined;
    if (reactions === null) stats.unsupportedReactionSchema = true;
    stats.disputedLids = jids.disputedCount;
    const contacts = new Map<string, number>();
    if (msgstore) {
      const linked = db.query<{ platform_id: string; contact_id: number }, []>(
        "SELECT platform_id, contact_id FROM identities WHERE platform = 'whatsapp' AND contact_id IS NOT NULL");
      for (const row of linked.iterate()) contacts.set(formatIdentifier(EVENT_SOURCE, row.platform_id), row.contact_id);
    }
    // Only an actual change of identity carries a link. Replaying the mapping
    // must respect a later decision to unlink the number.
    const links = new Map<string, number>();
    const keepContact = (person: string, event: MessageEvent) => {
      const contact = contacts.get(person);
      const phone = phoneNumberFromJid(event.rawData.chat_phone_jid ?? event.rawData.sender_phone_jid);
      if (contact && phone && !links.has(phone)) links.set(phone, contact);
    };
    if (msgstore) upgradeStoredEvents(db, account, owner, jids, identities, stats, keepContact);
    const excluded: string[] = [];
    const same = db.prepare("SELECT 1 FROM events WHERE source = ? AND source_id = ? AND source_account = ? AND raw_data->>'$.timestamp' = ?");
    const keyCollision = (event: MessageEvent) => event.rawData.chat_lid_jid === event.rawData.chat_jid &&
      !same.get(EVENT_SOURCE, event.sourceId, account, event.rawData.timestamp);
    // A one-to-one message by number may already be stored from that chat's
    // LID, under another number the now-disputed LID was mapped to before.
    const fromLid = db.prepare(
      `SELECT 1 FROM events WHERE source = ? AND source_id = ? AND source_account = ?
        AND (raw_data->>'$.timestamp' = ? OR raw_data->>'$.origin' = 'mac') AND raw_data->>'$.chat_jid' = ?`,
    );
    const storedUnderOtherNumber = (event: MessageEvent) =>
      chatKind(event.rawData.chat_jid) === "dm" &&
      phoneNumberFromJid(event.rawData.chat_jid) !== null &&
      jids
        .otherNumbersOf(event.rawData.chat_jid)
        .some(({ lid, phone }) =>
          fromLid.get(EVENT_SOURCE, messageId(phoneNumberFromJid(phone), event.rawData.from_me, event.rawData.key_id), account, event.rawData.timestamp, lid),
        );
    // Old imports used the edit key. A conflict leaves both events untouched.
    const oldEdit = db.prepare<{ id: number }, [string, string, string, string, number | null]>(`
      SELECT id FROM events
      WHERE source = ? AND source_id = ? AND source_account = ? AND type = ?
        AND raw_data->>'$.timestamp' = ? AND raw_data->>'$.origin' IS NOT 'mac'
    `);
    const rekey = db.prepare(`
      UPDATE OR IGNORE events SET source_id = ?, raw_data = json_set(raw_data, '$.key_id', ?, '$.edit_key_id', ?) WHERE id = ?
    `);
    const rememberEdit = db.prepare(`
      UPDATE events SET raw_data = json_set(raw_data, '$.edit_key_id', ?)
      WHERE source = ? AND source_id = ? AND source_account = ? AND type = ?
        AND raw_data->>'$.timestamp' = ? AND raw_data->>'$.origin' IS NOT 'mac' AND raw_data->>'$.edit_key_id' IS NULL
    `);
    const matchStoredMessage = (row: MessageRecord, event: MessageEvent) => {
      if (storedUnderOtherNumber(event)) return "conflict";
      if (!msgstore || !row.edit_key_id) return;
      const oldId = messageId(event.conversationId, row.from_me, row.edit_key_id);
      const old = oldEdit.get(EVENT_SOURCE, oldId, account, event.type, row.timestamp);
      if (old) return rekey.run(event.sourceId, row.key_id, row.edit_key_id, old.id).changes ? "updated" : "conflict";
      // A backup from before the edit keeps the text it originally supplied.
      if (rememberEdit.run(row.edit_key_id, EVENT_SOURCE, event.sourceId, account, event.type, row.timestamp).changes) return "updated";
    };
    // A backup can identify a group sender by number without supplying a LID mapping.
    const storedSender = (event: MessageEvent) => {
      if (!contacts.size || !event.rawData.sender_phone_jid) return;
      return db.query<{ person: string }, [string, string, string]>(
        "SELECT people->>0 AS person FROM events WHERE source = ? AND source_id = ? AND source_account = ?",
      ).get(EVENT_SOURCE, event.sourceId, account)?.person;
    };
    const updateExisting = (event: MessageEvent, peopleJson: string, sender: string | undefined, snapshot?: ReactionSnapshot) => {
      const key = [EVENT_SOURCE, event.sourceId, account] as const;
      const raw = event.rawData;
      const resolved = reconcile.run(
        peopleJson, raw.sender_jid, raw.sender_phone_jid, raw.sender_lid_jid, raw.chat_phone_jid,
        ...key, event.type, raw.timestamp, raw.chat_phone_jid, raw.sender_phone_jid,
      ).changes > 0;
      if (resolved && sender) keepContact(sender, event);
      return (snapshot && enrich(event, snapshot)) || resolved;
    };
    const rawJsonFor = (row: MessageRecord, event: MessageEvent, snapshot?: ReactionSnapshot) => JSON.stringify({
      origin: msgstore ? "backup" : "mac",
      ...event.rawData,
      edit_key_id: row.edit_key_id ?? undefined,
      ...snapshot,
      ...row.macReactions,
    });
    const store = (row: MessageRecord) => {
      if (msgstore && row.disappearing) excluded.push(keyDigest(row, jids.phoneOf(row.chat_jid) ?? row.chat_jid));
      const event = toEvent(row, owner, jids);
      if (typeof event === "string") {
        notImported(event);
        return;
      }
      const match = matchStoredMessage(row, event);
      if (match === "conflict") {
        stats.existing++;
        return;
      }
      for (const party of event.parties) identities.set(party.identifier, party.identity);
      const peopleJson = JSON.stringify(event.people);
      const snapshot = row.message_type === TEXT_MESSAGE_TYPE ? reactions?.get(row._id) : undefined;
      const rawJson = rawJsonFor(row, event, snapshot);
      const key = [EVENT_SOURCE, event.sourceId, account] as const;
      const inserted = insert.run(...key, event.type, event.timestamp, event.title, event.content, peopleJson, rawJson, options.importBatch, event.conversationId, event.durationMs, event.endTimestamp);

      if (inserted.changes > 0) {
        stats.imported++;
        if (event.durationMs !== null && event.rawData.chat_phone_jid) stats.callsAvailable++;
        return;
      }
      if (!msgstore) {
        stats.existing++;
        return;
      }
      const sender = storedSender(event);
      if (event.durationMs === null && completeMacMessage(db, account, event, peopleJson, rawJson, snapshot)) {
        if (sender) keepContact(sender, event);
        stats.updated++;
      } else if (keyCollision(event)) {
        notImported("key-collision");
      } else if (updateExisting(event, peopleJson, sender, snapshot) || match === "updated") {
        stats.updated++;
      } else {
        stats.existing++;
      }
    };
    for (const row of rows) store(row);
    if (msgstore) recordBackupState(db, msgstore, account, jids, excluded);
    if (msgstore || stats.imported) upsertIdentities(db, [...identities.values()]);
    for (const [phone, contact] of links) {
      if (db.query("SELECT 1 FROM identities WHERE platform = ? AND platform_id = ? AND contact_id IS NULL").get(PHONE_IDENTITY_PLATFORM, phone)) {
        linkIdentityToContact(db, PHONE_IDENTITY_PLATFORM, phone, contact);
      }
    }
  })();

  if (!msgstore && !stats.imported) return stats;
  stats.identities = identities.size;
  onImportComplete(db);
  return stats;
}

/**
 * Open a msgstore.db, or decrypt a `.crypt15` backup with WHATSAPP_BACKUP_KEY
 * into memory, without writing either to disk.
 */
export async function openMsgstore(path: string): Promise<Database> {
  // The path is left out: it can name the account, and --inspect output is meant to be shared.
  if (!existsSync(path)) throw new Error("WhatsApp database file not found");
  if (!path.endsWith(".crypt15")) {
    try {
      const db = new Database(path, { readonly: true });
      // SQLite reads the file on first use, so a file that isn't a database fails here.
      db.query("SELECT count(*) FROM sqlite_master").get();
      return db;
    } catch {
      throw new Error("Not a readable SQLite database");
    }
  }
  return await openBackup(path);
}

/** Decrypt a `.crypt15` backup with WHATSAPP_BACKUP_KEY and open it in memory. Nothing is written to disk. */
export async function openBackup(path: string): Promise<Database> {
  if (!path.endsWith(".crypt15")) throw new Error("Only encrypted WhatsApp backups (.crypt15) are accepted here");
  // Before reading a file of hundreds of MB.
  const key = backupKey();
  let file: Uint8Array;
  try {
    file = new Uint8Array(await Bun.file(path).arrayBuffer());
  } catch {
    // The inbox stores this message, so it must not carry the path.
    throw new Error("WhatsApp backup file could not be read");
  }
  const plain = decryptCrypt15(file, key);
  let db: Database;
  try {
    db = Database.deserialize(plain, { readonly: true });
  } catch (error) {
    if (/allocate memory/i.test((error as Error).message)) throw new Error("Decrypted WhatsApp backup is too large to open in memory");
    throw error;
  }
  // Keep sorts and automatic indexes over the plaintext off disk.
  db.exec("PRAGMA temp_store = MEMORY");
  return db;
}

/** The `whatsapp-backup` inbox parser. It takes only encrypted backups, so the inbox and archive never hold plaintext. */
export async function importBackupFile(db: Database, path: string, sourceAccount: string | null): Promise<ParserResult> {
  if (!sourceAccount) throw new Error("whatsapp-backup parser requires 'account' to be specified in config");
  const msgstore = await openBackup(path);
  try {
    const stats = importMsgstore(db, msgstore, { sourceAccount, importBatch: `${EVENT_SOURCE}-${sourceAccount}-${Date.now()}` });
    return {
      eventsAdded: stats.imported,
      callsAdded: stats.callsAvailable,
      eventsUpdated: stats.updated,
      metadata: {
        ...Object.fromEntries(Object.entries(stats.notImported).map(([reason, count]) => [`notImported:${reason}`, count])),
        ...(stats.disputedLids > 0 ? { disputedLids: stats.disputedLids } : {}),
        ...(stats.unsupportedReactionSchema ? { unsupportedReactionSchema: 1 } : {}),
      },
    };
  } finally {
    msgstore.close();
  }
}

/** The CLI prints only an error's message: no stack, whose frames can quote the code around the failure. */
async function runCli(args: string[]): Promise<void> {
  if (args[0] === "--inspect" && args.length === 2) {
    const msgstore = await openMsgstore(args[1] as string);
    console.log(inspectMsgstore(msgstore));
    msgstore.close();
  } else if (args.length === 2 && !args[0]?.startsWith("--")) {
    const [path, account] = args as [string, string];
    const msgstore = await openMsgstore(path);
    const db = getDb();
    initDb(db);
    const stats = importMsgstore(db, msgstore, { sourceAccount: account, importBatch: `${EVENT_SOURCE}-${account}-${Date.now()}` });
    console.log(`WhatsApp import complete:`);
    console.log(`  Imported: ${stats.imported}`);
    console.log(`  Already present: ${stats.existing}`);
    console.log(`  Updated: ${stats.updated}`);
    if (stats.unsupportedReactionSchema) console.log("  Reactions skipped: unsupported reaction schema");
    console.log(`  Identities: ${stats.identities}`);
    if (stats.disputedLids > 0) console.log(`  Disputed LIDs (see the WhatsApp setup docs): ${stats.disputedLids}`);
    for (const [reason, count] of Object.entries(stats.notImported).sort()) console.log(`  Not imported (${reason}): ${count}`);
    msgstore.close();
    db.close();
  } else {
    throw new Error(
      "Usage: bun run src/platforms/whatsapp/parser.ts <msgstore.db | msgstore.db.crypt15> <account>\n" +
        "   or: bun run src/platforms/whatsapp/parser.ts --inspect <msgstore.db | msgstore.db.crypt15>",
    );
  }
}

if (import.meta.main) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
