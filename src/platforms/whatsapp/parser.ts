/**
 * WhatsApp importer: text messages from Android's `msgstore.db`.
 *
 * Each database is a full snapshot, so every import walks every message and
 * `INSERT OR IGNORE` on WhatsApp's own message key drops those already stored.
 * Table and column names follow WhatsApp-Chat-Exporter's `android_handler.py`
 * (MIT); WhatsApp does not document the schema, so a database lacking any
 * column read here is refused before anything is read.
 *
 * CLI Usage:
 *   bun run src/platforms/whatsapp/parser.ts <msgstore.db> <account>
 *   bun run src/platforms/whatsapp/parser.ts --inspect <msgstore.db>
 */
import { Database } from "../../db/sqlite";
import { existsSync } from "node:fs";
import { extractConversationId } from "../../db/conversation-id";
import { formatIdentifier, upsertIdentities, type UpsertIdentityOptions } from "../../db/identities";
import { onImportComplete } from "../../db/import-hooks";
import { getDb, initDb } from "../../db/schema";
import { PHONE_IDENTITY_PLATFORM } from "../../lib/phone";
import { phoneNumberFromJid } from "./shared/jid";

export const EVENT_SOURCE = "whatsapp";

/** Every `(table, column)` the importer reads. */
export const REQUIRED_COLUMNS = {
  message: ["_id", "chat_row_id", "from_me", "key_id", "sender_jid_row_id", "timestamp", "text_data", "message_type", "status"],
  chat: ["_id", "jid_row_id", "subject", "ephemeral_expiration"],
  jid: ["_id", "raw_string"],
  jid_map: ["lid_row_id", "jid_row_id"],
  /** A row for each message sent while disappearing messages were on. */
  message_ephemeral: ["message_row_id"],
} as const satisfies Record<string, readonly string[]>;

export const TEXT_MESSAGE_TYPE = 0;
/** `message.status` of system rows (joins, renames, security-code changes). */
export const SYSTEM_STATUS = 6;
/** Non-text `message_type` codes the reference names; skipped by name. Any other code counts as unknown. */
export const SKIPPED_MESSAGE_TYPES: Readonly<Record<number, string>> = {
  1: "image",
  2: "audio",
  5: "location",
  15: "deleted",
  20: "sticker",
};

/** Required columns the database lacks, as `table.column`. */
export function missingColumns(db: Database): string[] {
  const missing: string[] = [];
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const present = new Set(
      (db.query(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((row) => row.name),
    );
    for (const column of columns) if (!present.has(column)) missing.push(`${table}.${column}`);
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
      const columns = (db.query(`SELECT name FROM pragma_table_info(?)`).all(name) as { name: string }[]).map((c) => c.name);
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
  /** Already imported from an earlier snapshot, unchanged. */
  existing: number;
  /** Already imported, but whose sender or chat now resolves differently (a LID the phone has since mapped to a number). */
  updated: number;
  identities: number;
  /** LID ↔ number mappings that contradict one already stored. Messages that need either are skipped as `lid-disputed`. */
  mappingConflicts: number;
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
}

/** A JID with whichever of its phone and LID forms are known. */
interface Resolved {
  jid: string;
  phoneJid: string | null;
  lidJid: string | null;
  /** A LID whose number backups disagree on: who it is can't be told. */
  disputed?: true;
}

/** The account's undisputed LID ↔ number mappings, one number per LID and one LID per number (see learnMappings). */
class JidMap {
  private readonly lidToPhone = new Map<string, string>();
  private readonly phoneToLid = new Map<string, string>();
  private readonly disputed = new Set<string>();

  add(lid: string, phone: string, disputed: boolean): void {
    if (disputed) {
      this.disputed.add(lid);
      return;
    }
    this.lidToPhone.set(lid, phone);
    this.phoneToLid.set(phone, lid);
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

/** WhatsApp launched in 2009; an earlier time is a timestamp in seconds or garbage. */
const EARLIEST_TIMESTAMP = Date.UTC(2009, 0, 1);

/** Why a row's chat, or its place in it, keeps it out, or null when neither does. */
function chatSkipReason(row: MessageRow): string | null {
  if (row.chat_jid === null) return "no-chat";
  const kind = chatKind(row.chat_jid);
  if (!kind) return `chat:${leftOutChat(row.chat_jid)}`;
  const disappearing = disappearingReason(row);
  if (disappearing) return disappearing;
  if (row.status === SYSTEM_STATUS) return "system";
  return null;
}

/**
 * The owner chose not to keep what senders meant to disappear: nothing from a
 * chat with the timer on now, nor any message sent while it was on. A timer
 * that isn't 0, NULL or a positive number of seconds is not understood, so
 * its chat is left out rather than imported.
 */
function disappearingReason(row: MessageRow): string | null {
  const timer = row.chat_expiration;
  if (timer !== null && timer !== 0) {
    return typeof timer === "number" && Number.isSafeInteger(timer) && timer > 0 ? "disappearing:chat" : "disappearing:invalid";
  }
  return row.disappearing ? "disappearing:message" : null;
}

function validTimestamp(timestamp: unknown): boolean {
  return (
    typeof timestamp === "number" &&
    Number.isSafeInteger(timestamp) &&
    timestamp >= EARLIEST_TIMESTAMP &&
    !Number.isNaN(new Date(timestamp).getTime())
  );
}

/** Why a row is not a text message to import, or null when it is. */
function skipReason(row: MessageRow): string | null {
  const chatReason = chatSkipReason(row);
  if (chatReason) return chatReason;
  if (row.message_type !== TEXT_MESSAGE_TYPE) {
    if (typeof row.message_type !== "number" || !Number.isSafeInteger(row.message_type)) return "type:invalid";
    const named = SKIPPED_MESSAGE_TYPES[row.message_type];
    return named ? `type:${named}` : `type:unknown:${row.message_type}`;
  }
  if (typeof row.text_data !== "string" || row.text_data.trim() === "") return "no-text";
  if (typeof row.key_id !== "string" || row.key_id === "") return "no-key";
  if (row.from_me !== 0 && row.from_me !== 1) return "invalid-direction";
  if (!validTimestamp(row.timestamp)) return "invalid-timestamp";
  return null;
}

interface MessageEvent {
  sourceId: string;
  type: string;
  timestamp: string;
  title: string;
  content: string;
  people: string[];
  parties: Party[];
  rawData: { chat_phone_jid: string | null; sender_phone_jid: string | null } & Record<string, unknown>;
  conversationId: string;
}

/** The forms of a chat or sender stored with each event, so a later import can resolve a LID an older snapshot can't. */
function forms<P extends "chat" | "sender">(prefix: P, resolved: Resolved | null) {
  return {
    [`${prefix}_lid_jid`]: resolved?.lidJid ?? null,
    [`${prefix}_phone_jid`]: resolved?.phoneJid ?? null,
  } as Record<`${P}_lid_jid` | `${P}_phone_jid`, string | null>;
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

  const rawData = {
    key_id: row.key_id,
    from_me: row.from_me,
    timestamp: row.timestamp,
    text_data: row.text_data,
    message_type: row.message_type,
    status: row.status,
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
  const messageKey = `${row.from_me}:${row.key_id}`;
  const sourceId = `${conversationId}:${messageKey}`;
  return {
    sourceId,
    type: `message:${kind}`,
    timestamp: new Date(row.timestamp as number).toISOString(),
    title: chat ? chat.label : row.chat_subject?.trim() || chatJid,
    content: row.text_data as string,
    people: sender ? [sender.identifier, owner] : [owner, ...(chat ? [chat.identifier] : [])],
    parties: [chat, sender].filter((party): party is Party => party !== null),
    rawData,
    conversationId,
  };
}

const MESSAGES_SQL = `
  SELECT m.from_me, m.key_id, m.timestamp, m.text_data, m.message_type, m.status,
    chat_jid.raw_string AS chat_jid, c.subject AS chat_subject, c.ephemeral_expiration AS chat_expiration,
    sender_jid.raw_string AS sender_jid,
    m._id IN (SELECT message_row_id FROM message_ephemeral) AS disappearing
  FROM message m
  LEFT JOIN chat c ON c._id = m.chat_row_id
  LEFT JOIN jid chat_jid ON chat_jid._id = c.jid_row_id
  LEFT JOIN jid sender_jid ON sender_jid._id = m.sender_jid_row_id
`;

/**
 * Store the snapshot's LID ↔ number mappings for the account and load every
 * one stored. Snapshots can drop a mapping an earlier one had, so mappings are
 * kept across imports. A mapping that contradicts a stored one (the LID with
 * another number, or the number with another LID, as after a number change)
 * marks every LID involved as disputed: stored messages stay as they are, and
 * messages that need a disputed LID are skipped until the owner resolves it.
 */
function learnMappings(db: Database, msgstore: Database, account: string): { jids: JidMap; conflicts: number; learned: string[] } {
  const byLid = db.prepare("SELECT phone_jid FROM whatsapp_lid_map WHERE source_account = ? AND lid_jid = ?");
  const byPhone = db.prepare("SELECT lid_jid FROM whatsapp_lid_map WHERE source_account = ? AND phone_jid = ? AND lid_jid <> ?");
  const insert = db.prepare("INSERT INTO whatsapp_lid_map (source_account, lid_jid, phone_jid, disputed) VALUES (?, ?, ?, ?)");
  const dispute = db.prepare("UPDATE whatsapp_lid_map SET disputed = 1 WHERE source_account = ? AND (lid_jid = ? OR phone_jid = ?)");
  let conflicts = 0;
  const learned: string[] = [];
  const pairs = msgstore.query(`
    SELECT lid.raw_string AS lid, phone.raw_string AS phone FROM jid_map map
    JOIN jid lid ON lid._id = map.lid_row_id
    JOIN jid phone ON phone._id = map.jid_row_id
  `).all() as { lid: unknown; phone: unknown }[];
  for (const { lid, phone } of pairs) {
    if (typeof lid !== "string" || !LID.test(lid) || typeof phone !== "string" || !phoneNumberFromJid(phone)) continue;
    const stored = byLid.get(account, lid) as { phone_jid: string } | null;
    const lidTaken = stored !== null && stored.phone_jid !== phone;
    const phoneTaken = byPhone.get(account, phone, lid) !== null;
    if (!lidTaken && !phoneTaken) {
      if (!stored) {
        insert.run(account, lid, phone, 0);
        learned.push(lid);
      }
      continue;
    }
    conflicts++;
    if (!stored) insert.run(account, lid, phone, 1);
    dispute.run(account, lid, phone);
  }
  const jids = new JidMap();
  const rows = db.query("SELECT lid_jid, phone_jid, disputed FROM whatsapp_lid_map WHERE source_account = ?").all(account) as {
    lid_jid: string;
    phone_jid: string;
    disputed: number;
  }[];
  for (const row of rows) jids.add(row.lid_jid, row.phone_jid, row.disputed === 1);
  return { jids, conflicts, learned };
}

/**
 * Stored events whose chat or sender is a LID this import first mapped, moved
 * to the number whether or not this snapshot still holds the message. A
 * one-to-one message takes the number's source_id; if a snapshot that knew
 * only the number already stored it there, the LID copy is dropped. Only ids
 * are collected up front, so memory doesn't grow with message history.
 */
function upgradeStoredEvents(
  db: Database,
  account: string,
  owner: string,
  jids: JidMap,
  learned: string[],
  identities: Map<string, UpsertIdentityOptions>,
): number {
  if (learned.length === 0) return 0;
  const lids = JSON.stringify(learned);
  const ids = db.query(`
    SELECT id FROM events
    WHERE source = ? AND source_account = ?
      AND ((raw_data->>'$.chat_phone_jid' IS NULL AND raw_data->>'$.chat_jid' IN (SELECT value FROM json_each(?)))
        OR (raw_data->>'$.sender_phone_jid' IS NULL AND raw_data->>'$.sender_jid' IN (SELECT value FROM json_each(?))))
  `).all(EVENT_SOURCE, account, lids, lids) as { id: number }[];
  const read = db.prepare("SELECT raw_data FROM events WHERE id = ?");
  const move = db.prepare("UPDATE OR IGNORE events SET source_id = ?, title = ?, people = ?, raw_data = ?, conversation_id = ? WHERE id = ?");
  const drop = db.prepare("DELETE FROM events WHERE id = ?");
  let upgraded = 0;
  for (const { id } of ids) {
    const { raw_data } = read.get(id) as { raw_data: string };
    const raw = JSON.parse(raw_data) as MessageRow;
    const event = toEvent({ ...raw, chat_expiration: 0, disappearing: 0 }, owner, jids);
    if (typeof event === "string") continue;
    for (const party of event.parties) identities.set(party.identifier, party.identity);
    const fields = [event.sourceId, event.title, JSON.stringify(event.people), JSON.stringify(event.rawData), event.conversationId] as const;
    if (move.run(...fields, id).changes === 0) drop.run(id);
    upgraded++;
  }
  return upgraded;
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
  const account = normaliseAccount(options.sourceAccount);
  assertSupportedSchema(msgstore);

  const stats: ImportStats = { imported: 0, existing: 0, updated: 0, identities: 0, mappingConflicts: 0, notImported: {} };
  const identities = new Map<string, UpsertIdentityOptions>();
  const owner = formatIdentifier(PHONE_IDENTITY_PLATFORM, account);
  identities.set(owner, { platform: PHONE_IDENTITY_PLATFORM, platformId: account });
  const insert = db.prepare(`
    INSERT OR IGNORE INTO events (
      source, source_id, source_account, type, timestamp,
      title, content, people, raw_data, import_batch, conversation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // A stored row whose sender the snapshot now names by number, with no
  // mapping to its LID, takes the number. An older snapshot replayed later
  // never undoes that, and a group rename leaves earlier messages under the
  // subject they were imported with.
  const reconcile = db.prepare(`
    UPDATE events SET title = ?, people = ?, raw_data = ?, conversation_id = ?
    WHERE source = ? AND source_id = ? AND source_account = ?
      AND ((raw_data->>'$.chat_phone_jid' IS NULL AND ? IS NOT NULL)
        OR (raw_data->>'$.sender_phone_jid' IS NULL AND ? IS NOT NULL))
  `);
  const notImported = (reason: string) => {
    stats.notImported[reason] = (stats.notImported[reason] ?? 0) + 1;
  };

  db.transaction(() => {
    const { jids, conflicts, learned } = learnMappings(db, msgstore, account);
    stats.mappingConflicts = conflicts;
    stats.updated += upgradeStoredEvents(db, account, owner, jids, learned, identities);
    for (const row of msgstore.query(MESSAGES_SQL).iterate() as IterableIterator<MessageRow>) {
      const event = toEvent(row, owner, jids);
      if (typeof event === "string") {
        notImported(event);
        continue;
      }
      for (const party of event.parties) identities.set(party.identifier, party.identity);
      const peopleJson = JSON.stringify(event.people);
      const rawJson = JSON.stringify(event.rawData);
      const key = [EVENT_SOURCE, event.sourceId, account] as const;
      const inserted = insert.run(...key, event.type, event.timestamp, event.title, event.content, peopleJson, rawJson, options.importBatch, event.conversationId);
      if (inserted.changes > 0) stats.imported++;
      else if (reconcile.run(event.title, peopleJson, rawJson, event.conversationId, ...key, event.rawData.chat_phone_jid, event.rawData.sender_phone_jid).changes > 0) stats.updated++;
      else stats.existing++;
    }
  })();

  upsertIdentities(db, [...identities.values()]);
  stats.identities = identities.size;
  onImportComplete(db);
  return stats;
}

/** Open a plaintext msgstore.db without writing to it. */
export function openMsgstore(path: string): Database {
  // The path is left out: it can name the account, and --inspect output is meant to be shared.
  if (!existsSync(path)) throw new Error("WhatsApp database file not found");
  try {
    const db = new Database(path, { readonly: true });
    // SQLite reads the file on first use, so a file that isn't a database fails here.
    db.query("SELECT count(*) FROM sqlite_master").get();
    return db;
  } catch {
    throw new Error("Not a readable SQLite database");
  }
}

/** The CLI prints only an error's message: no stack, whose frames can quote the code around the failure. */
function runCli(args: string[]): void {
  if (args[0] === "--inspect" && args.length === 2) {
    const msgstore = openMsgstore(args[1] as string);
    console.log(inspectMsgstore(msgstore));
    msgstore.close();
  } else if (args.length === 2 && !args[0]?.startsWith("--")) {
    const [path, account] = args as [string, string];
    const msgstore = openMsgstore(path);
    const db = getDb();
    initDb(db);
    const stats = importMsgstore(db, msgstore, { sourceAccount: account, importBatch: `${EVENT_SOURCE}-${account}-${Date.now()}` });
    console.log(`WhatsApp import complete:`);
    console.log(`  Imported: ${stats.imported}`);
    console.log(`  Already present: ${stats.existing}`);
    console.log(`  Updated: ${stats.updated}`);
    console.log(`  Identities: ${stats.identities}`);
    if (stats.mappingConflicts > 0) console.log(`  Contradicting LID mappings: ${stats.mappingConflicts}`);
    for (const [reason, count] of Object.entries(stats.notImported).sort()) console.log(`  Not imported (${reason}): ${count}`);
    msgstore.close();
    db.close();
  } else {
    console.log("Usage: bun run src/platforms/whatsapp/parser.ts <msgstore.db> <account>");
    console.log("   or: bun run src/platforms/whatsapp/parser.ts --inspect <msgstore.db>");
    process.exit(1);
  }
}

if (import.meta.main) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
