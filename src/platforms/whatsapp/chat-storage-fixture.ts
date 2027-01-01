import { Database } from "../../db/sqlite";
import { seed } from "../../testing/seed";
import type { FixtureChat, FixtureMessage } from "./msgstore-fixture";

export function buildChatStorage(path: string, chats: (FixtureChat & { sessionType?: number })[], messages: FixtureMessage[]) {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  seed(db, () => {
    db.exec(`
      CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZGROUPMEMBER INTEGER,
        ZISFROMME INTEGER, ZSTANZAID VARCHAR, ZMESSAGEDATE TIMESTAMP, ZMESSAGETYPE INTEGER, ZTEXT VARCHAR);
      CREATE INDEX message_date ON ZWAMESSAGE(ZMESSAGEDATE);
      CREATE TABLE ZWAMESSAGEINFO (ZMESSAGE INTEGER PRIMARY KEY, ZRECEIPTINFO BLOB);
      CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID VARCHAR, ZPARTNERNAME VARCHAR, ZSESSIONTYPE INTEGER);
      CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZMEMBERJID VARCHAR);
    `);
    for (const chat of chats) {
      db.prepare("INSERT INTO ZWACHATSESSION VALUES (NULL, ?, ?, ?)").run(
        chat.jid, chat.subject ?? null, chat.sessionType ?? (chat.jid.endsWith("@g.us") ? 1 : 0),
      );
    }
    for (const message of messages) appendText(db, message);
  });
  return db;
}

export function appendText(db: Database, message: FixtureMessage) {
  const sender = message.sender && db.prepare("INSERT INTO ZWAGROUPMEMBER VALUES (NULL, ?)").run(message.sender);
  const row = db.prepare(`
    INSERT INTO ZWAMESSAGE VALUES (NULL, (SELECT Z_PK FROM ZWACHATSESSION WHERE ZCONTACTJID = ?), ?, ?, ?, ?, ?, ?)
  `).run(message.chat, sender ? Number(sender.lastInsertRowid) : null, Number(message.fromMe), message.keyId,
    (message.timestamp - Date.UTC(2001, 0, 1)) / 1000, message.messageType ?? 0, message.text);
  if (message.reactions) db.prepare("INSERT INTO ZWAMESSAGEINFO VALUES (?, ?)").run(row.lastInsertRowid, receipt(message.reactions));
}

function varint(n: number): number[] {
  return n < 128 ? [n] : [(n & 127) | 128, ...varint(Math.floor(n / 128))];
}

function field(tag: number, value: string | number | number[]) {
  if (typeof value === "number") return [tag * 8, ...varint(value)];
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [tag * 8 + 2, ...varint(bytes.length), ...bytes];
}

export function receipt(reactions: NonNullable<FixtureMessage["reactions"]>, local?: { emoji: string; timestamp: number }) {
  const entries = reactions.flatMap(({ fromMe, sender, emoji, timestamp }, i) => field(1, [
    ...field(1, `REACTION-${i}`),
    ...(fromMe ? field(6, 1) : field(2, sender ?? "100000000000001@lid")),
    ...(emoji ? field(3, emoji) : []),
    ...field(4, timestamp), ...field(5, 1), ...field(7, 2),
  ]));
  if (local) entries.push(...field(2, [
    ...field(1, "LOCAL-REACTION"), ...(local.emoji ? field(2, local.emoji) : []),
    ...field(3, local.timestamp), ...field(4, 1), ...field(7, 2),
  ]));
  return Uint8Array.from([...field(2, 1), ...field(7, entries)]);
}
