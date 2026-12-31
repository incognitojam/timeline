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
  db.prepare(`
    INSERT INTO ZWAMESSAGE VALUES (NULL, (SELECT Z_PK FROM ZWACHATSESSION WHERE ZCONTACTJID = ?), ?, ?, ?, ?, ?, ?)
  `).run(message.chat, sender ? Number(sender.lastInsertRowid) : null, Number(message.fromMe), message.keyId,
    (message.timestamp - Date.UTC(2001, 0, 1)) / 1000, message.messageType ?? 0, message.text);
}
