/**
 * Synthetic `msgstore.db` for tests, the seed and timing runs. The core
 * schema follows REQUIRED_COLUMNS, with separate optional reaction and edit tables.
 */
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { Database } from "../../db/sqlite";
import { fileKey } from "./crypt15";
import { CALL_MESSAGE_TYPE, EDIT_COLUMNS, REACTION_COLUMNS, REQUIRED_COLUMNS, SYSTEM_STATUS, TEXT_MESSAGE_TYPE } from "./parser";

export interface FixtureChat {
  /** `447700900123@s.whatsapp.net`, `<id>@lid`, `<id>@g.us`, `status@broadcast`, … */
  jid: string;
  subject?: string;
  /** The disappearing-messages timer the chat has on now, in seconds. */
  disappearingSeconds?: number;
}

export interface FixtureMessage {
  chat: string;
  fromMe: boolean;
  keyId: string;
  originalKeyId?: string;
  /** Milliseconds since the epoch. */
  timestamp: number;
  text: string | null;
  /** The sender's JID, for messages others sent to a group. */
  sender?: string;
  messageType?: number;
  callSeconds?: number;
  system?: true;
  /** Sent while disappearing messages were on. */
  disappearing?: true;
  reactions?: { emoji: string; timestamp: number; fromMe: boolean; sender?: string }[];
}

export interface Msgstore {
  chats: readonly FixtureChat[];
  messages: Iterable<FixtureMessage>;
  /** LID JID → phone JID, as the phone has learned them. */
  lidMap?: Readonly<Record<string, string>>;
}

/**
 * Build the database in memory. `omit` drops `table.column` pairs, or whole
 * tables by name, to exercise the schema check.
 */
export function buildMsgstore(store: Msgstore, options: { omit?: readonly string[] } = {}): Database {
  const omit = new Set(options.omit ?? []);
  const db = new Database(":memory:");
  const columnsOf: Record<string, string[]> = {};
  for (const [table, columns] of Object.entries({ ...REQUIRED_COLUMNS, ...REACTION_COLUMNS, message_edit_info: EDIT_COLUMNS })) {
    if (omit.has(table)) continue;
    const kept = columns.filter((column) => !omit.has(`${table}.${column}`));
    columnsOf[table] = kept;
    // A table needs a column; keep an unrelated one when every required one is omitted.
    const ddl = kept.length > 0 ? kept.map((c) => (c === "_id" ? "_id INTEGER PRIMARY KEY" : c)) : ["unused"];
    db.exec(`CREATE TABLE ${table} (${ddl.join(", ")})`);
  }

  const inserters = new Map<string, (row: Record<string, unknown>) => number>();
  /** The new row's rowid. */
  const insert = (table: string, row: Record<string, unknown>): number => {
    const columns = columnsOf[table];
    if (!columns || columns.length === 0) return 0;
    let run = inserters.get(table);
    if (!run) {
      const statement = db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
      run = (values) => Number(statement.run(...columns.map((c) => (values[c] ?? null) as string | number | null)).lastInsertRowid);
      inserters.set(table, run);
    }
    return run(row);
  };

  const jidIds = new Map<string, number>();
  const jidId = (raw: string): number => {
    let id = jidIds.get(raw);
    if (id === undefined) {
      id = jidIds.size + 1;
      jidIds.set(raw, id);
      insert("jid", { _id: id, raw_string: raw });
    }
    return id;
  };
  const chatIds = new Map<string, number>();

  db.transaction(() => {
    for (const chat of store.chats) {
      const id = chatIds.size + 1;
      chatIds.set(chat.jid, id);
      insert("chat", { _id: id, jid_row_id: jidId(chat.jid), subject: chat.subject, ephemeral_expiration: chat.disappearingSeconds ?? 0 });
    }
    for (const [lid, phone] of Object.entries(store.lidMap ?? {})) {
      insert("jid_map", { lid_row_id: jidId(lid), jid_row_id: jidId(phone) });
    }
    for (const message of store.messages) {
      const chat = chatIds.get(message.chat);
      if (chat === undefined) throw new Error(`Fixture message ${message.keyId} names unknown chat ${message.chat}`);
      const fromMe = message.fromMe ? 1 : 0;
      const isCall = message.callSeconds !== undefined;
      const messageId = insert("message", {
        chat_row_id: chat,
        from_me: fromMe,
        key_id: message.keyId,
        sender_jid_row_id: message.sender ? jidId(message.sender) : 0,
        timestamp: message.timestamp,
        text_data: message.text,
        message_type: isCall ? CALL_MESSAGE_TYPE : message.messageType ?? TEXT_MESSAGE_TYPE,
        status: message.system || isCall ? SYSTEM_STATUS : 0,
      });
      if (isCall) {
        const log = insert("call_log", {
          jid_row_id: jidId(message.chat), from_me: fromMe, timestamp: message.timestamp,
          duration: message.callSeconds, video_call: 0, group_jid_row_id: 0, call_type: 0,
        });
        insert("message_call_log", { message_row_id: messageId, call_log_row_id: log });
      }
      if (message.originalKeyId) insert("message_edit_info", { message_row_id: messageId, original_key_id: message.originalKeyId });
      if (message.disappearing) insert("message_ephemeral", { message_row_id: messageId });
      for (const reaction of message.reactions ?? []) {
        const addon = insert("message_add_on", {
          chat_row_id: chat, parent_message_row_id: messageId, message_add_on_type: 56, expiry_type: 0,
          timestamp: reaction.timestamp, from_me: reaction.fromMe ? 1 : 0,
          sender_jid_row_id: reaction.sender ? jidId(reaction.sender) : -1,
        });
        insert("message_add_on_reaction", { message_add_on_row_id: addon, reaction: reaction.emoji });
      }
    }
  })();
  return db;
}

/** A `.crypt15` backup of `plain` in the layout `decryptCrypt15` reads, with the smallest header that carries the IV. */
export function encryptCrypt15(plain: Uint8Array, rootKey: Uint8Array): Uint8Array {
  const iv = randomBytes(16);
  const header = Buffer.concat([Buffer.from([0x08, 0x01, 0x1a, 0x12, 0x0a, 0x10]), iv]);
  const cipher = createCipheriv("aes-256-gcm", fileKey(rootKey), iv);
  const ciphertext = Buffer.concat([cipher.update(deflateSync(plain)), cipher.final()]);
  const body = Buffer.concat([Buffer.from([header.length, 0x01]), header, ciphertext, cipher.getAuthTag()]);
  return Buffer.concat([body, createHash("md5").update(body).digest()]);
}
