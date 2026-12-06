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
  message: ["chat_row_id", "from_me", "key_id", "sender_jid_row_id", "timestamp", "text_data", "message_type", "status"],
  chat: ["_id", "jid_row_id", "subject"],
  jid: ["_id", "raw_string"],
  jid_map: ["lid_row_id", "jid_row_id"],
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
  chat_phone_jid: string | null;
  chat_subject: string | null;
  sender_jid: string | null;
  sender_phone_jid: string | null;
}

interface Party {
  identifier: string;
  identity: UpsertIdentityOptions;
  label: string;
}

/** A person by their number when the phone knows it, else by their LID. */
function partyFor(jid: string | null, phoneJid: string | null): Party | null {
  const phone = phoneNumberFromJid(phoneJid) ?? phoneNumberFromJid(jid);
  if (phone) {
    return {
      identifier: formatIdentifier(PHONE_IDENTITY_PLATFORM, phone),
      identity: { platform: PHONE_IDENTITY_PLATFORM, platformId: phone },
      label: phone,
    };
  }
  const lid = jid ? /^(\d+)@lid$/.exec(jid) : null;
  if (!lid) return null;
  const platformId = `lid:${lid[1]}`;
  return {
    identifier: formatIdentifier(EVENT_SOURCE, platformId),
    identity: { platform: EVENT_SOURCE, platformId },
    label: jid as string,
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

/** Why a row is not a text message to import, or null when it is. */
function skipReason(row: MessageRow): string | null {
  if (row.chat_jid === null) return "no-chat";
  const kind = chatKind(row.chat_jid);
  if (!kind) return `chat:${leftOutChat(row.chat_jid)}`;
  if (row.status === SYSTEM_STATUS) return "system";
  if (row.message_type !== TEXT_MESSAGE_TYPE) {
    if (typeof row.message_type !== "number" || !Number.isSafeInteger(row.message_type)) return "type:invalid";
    const named = SKIPPED_MESSAGE_TYPES[row.message_type];
    return named ? `type:${named}` : `type:unknown:${row.message_type}`;
  }
  if (typeof row.text_data !== "string" || row.text_data === "") return "no-text";
  if (typeof row.key_id !== "string" || row.key_id === "") return "no-key";
  if (row.from_me !== 0 && row.from_me !== 1) return "invalid-direction";
  if (
    typeof row.timestamp !== "number" ||
    !Number.isSafeInteger(row.timestamp) ||
    row.timestamp <= 0 ||
    Number.isNaN(new Date(row.timestamp).getTime())
  ) {
    return "invalid-timestamp";
  }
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

/** The event a row becomes, or why it is not imported. */
function toEvent(row: MessageRow, owner: string): MessageEvent | string {
  const reason = skipReason(row);
  if (reason) return reason;
  const chatJid = row.chat_jid as string;
  const kind = chatKind(chatJid);
  const fromMe = row.from_me === 1;
  const chat = kind === "dm" ? partyFor(chatJid, row.chat_phone_jid) : null;
  if (kind === "dm" && !chat) return "unsupported-jid";
  // In a group the sender is on the row; in a one-to-one chat it is the chat.
  const sender = fromMe ? null : kind === "group" ? partyFor(row.sender_jid, row.sender_phone_jid) : chat;
  if (!fromMe && !sender) return "no-sender";

  const rawData = {
    key_id: row.key_id,
    from_me: row.from_me,
    timestamp: row.timestamp,
    text_data: row.text_data,
    message_type: row.message_type,
    status: row.status,
    chat_jid: chatJid,
    chat_phone_jid: row.chat_phone_jid,
    chat_subject: row.chat_subject,
    sender_jid: row.sender_jid,
    sender_phone_jid: row.sender_phone_jid,
  };
  const conversationId = extractConversationId(EVENT_SOURCE, rawData);
  if (!conversationId) throw new Error(`No conversation id for WhatsApp chat ${chatJid}`);
  return {
    sourceId: `${chatJid}:${row.from_me}:${row.key_id}`,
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
    chat_jid.raw_string AS chat_jid, chat_phone.raw_string AS chat_phone_jid, c.subject AS chat_subject,
    sender_jid.raw_string AS sender_jid, sender_phone.raw_string AS sender_phone_jid
  FROM message m
  LEFT JOIN chat c ON c._id = m.chat_row_id
  LEFT JOIN jid chat_jid ON chat_jid._id = c.jid_row_id
  LEFT JOIN jid_map chat_map ON chat_map.lid_row_id = c.jid_row_id
  LEFT JOIN jid chat_phone ON chat_phone._id = chat_map.jid_row_id
  LEFT JOIN jid sender_jid ON sender_jid._id = m.sender_jid_row_id
  LEFT JOIN jid_map sender_map ON sender_map.lid_row_id = m.sender_jid_row_id
  LEFT JOIN jid sender_phone ON sender_phone._id = sender_map.jid_row_id
`;

export function importMsgstore(db: Database, msgstore: Database, options: ImportOptions): ImportStats {
  if (options.sourceAccount.trim() === "") throw new Error("WhatsApp import requires an account");
  assertSupportedSchema(msgstore);

  const stats: ImportStats = { imported: 0, existing: 0, updated: 0, identities: 0, notImported: {} };
  const identities = new Map<string, UpsertIdentityOptions>();
  const owner = formatIdentifier(PHONE_IDENTITY_PLATFORM, options.sourceAccount);
  identities.set(owner, { platform: PHONE_IDENTITY_PLATFORM, platformId: options.sourceAccount });
  const insert = db.prepare(`
    INSERT OR IGNORE INTO events (
      source, source_id, source_account, type, timestamp,
      title, content, people, raw_data, import_batch, conversation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Only a LID the phone has since mapped to a number updates a stored row:
  // an older snapshot replayed later never undoes the mapping, and a group
  // rename leaves earlier messages under the subject they were imported with.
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
    for (const row of msgstore.query(MESSAGES_SQL).iterate() as IterableIterator<MessageRow>) {
      const event = toEvent(row, owner);
      if (typeof event === "string") {
        notImported(event);
        continue;
      }
      for (const party of event.parties) identities.set(party.identifier, party.identity);
      const peopleJson = JSON.stringify(event.people);
      const rawJson = JSON.stringify(event.rawData);
      const key = [EVENT_SOURCE, event.sourceId, options.sourceAccount] as const;
      const inserted = insert.run(
        ...key,
        event.type,
        event.timestamp,
        event.title,
        event.content,
        peopleJson,
        rawJson,
        options.importBatch,
        event.conversationId,
      );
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
