/**
 * Synthetic `msgstore.db` for tests, the seed and timing runs. Its tables hold
 * exactly the columns the importer requires (REQUIRED_COLUMNS), so the
 * fixture follows the importer rather than a real backup's full schema.
 */
import { Database } from "../../db/sqlite";
import { REQUIRED_COLUMNS, SYSTEM_STATUS, TEXT_MESSAGE_TYPE } from "./parser";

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
  /** Milliseconds since the epoch. */
  timestamp: number;
  text: string | null;
  /** The sender's JID, for messages others sent to a group. */
  sender?: string;
  messageType?: number;
  system?: true;
  /** Sent while disappearing messages were on. */
  disappearing?: true;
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
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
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
      insert("chat", { _id: id, jid_row_id: jidId(chat.jid), subject: chat.subject ?? null, ephemeral_expiration: chat.disappearingSeconds ?? 0 });
    }
    for (const [lid, phone] of Object.entries(store.lidMap ?? {})) {
      insert("jid_map", { lid_row_id: jidId(lid), jid_row_id: jidId(phone) });
    }
    for (const message of store.messages) {
      const chat = chatIds.get(message.chat);
      if (chat === undefined) throw new Error(`Fixture message ${message.keyId} names unknown chat ${message.chat}`);
      const messageId = insert("message", {
        chat_row_id: chat,
        from_me: message.fromMe ? 1 : 0,
        key_id: message.keyId,
        sender_jid_row_id: message.sender ? jidId(message.sender) : 0,
        timestamp: message.timestamp,
        text_data: message.text,
        message_type: message.messageType ?? TEXT_MESSAGE_TYPE,
        status: message.system ? SYSTEM_STATUS : 0,
      });
      if (message.disappearing) insert("message_ephemeral", { message_row_id: messageId });
    }
  })();
  return db;
}
