import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteSyncState, getAppStateDb, getSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { insertInboxSource } from "../../inbox/sources-store";
import { LocalWorkGate } from "../../jobs/local-work";
import { foundNothingNew } from "../../shared/sync-outcome";
import { createSyncSourceRoutes } from "../../api/sync-sources";
import { runSyncSource } from "../../sync/run";
import { appendText, buildChatStorage } from "./chat-storage-fixture";
import { buildMsgstore, type FixtureMessage, type Msgstore } from "./msgstore-fixture";
import { importMsgstore } from "./parser";
import { syncWhatsAppMac, whatsappMacSyncSource as source } from "./sync";

const account = "+447700900000";
const lid = "100000000000001@lid";
const phone = "447700900001@s.whatsapp.net";
const other = "447700900002@s.whatsapp.net";
const group = "120363000000000001@g.us";
const chats = [{ jid: lid }, { jid: group, subject: "Book club" }];
const dm = { chat: lid, text: "Good morning", timestamp: Date.UTC(2026, 11, 1), keyId: "ONE", fromMe: false } satisfies FixtureMessage;
const reply = { ...dm, chat: group, sender: lid, text: "See you there", keyId: "TWO" };
const app = getAppStateDb();
let db: Database;
let path: string;
let protectedFile: string;
let open: boolean;

beforeEach(() => {
  path = join(mkdtempSync(join(tmpdir(), "WhatsApp Mac ")), "ChatStorage.sqlite");
  protectedFile = path + ".protected";
  writeFileSync(protectedFile, "");
  open = true;
  db = getDb();
  initDb(db);
  insertInboxSource(app, "mac-test", { type: "local", local: "whatsapp", account, parser: "whatsapp-backup" });
});

afterEach(() => {
  deleteSyncState(app, source.name);
  app.exec("DELETE FROM inbox_sources WHERE name='mac-test'; DELETE FROM sync_log WHERE source='whatsapp-mac'");
  db.exec("DELETE FROM events WHERE source='whatsapp'; DELETE FROM whatsapp_backup_state; DELETE FROM whatsapp_lid_map");
  db.close();
});

function backup(store: Msgstore) {
  using snapshot = buildMsgstore(store);
  return importMsgstore(db, snapshot, { sourceAccount: account, importBatch: "nightly" });
}
const run = () => syncWhatsAppMac({ config: { sources: {} }, verbose: false }, path, protectedFile, () => open);
const events = () => db.query<{ id: number; raw_data: string; content: string }, []>(`
  SELECT id, source_id, source_account, type, timestamp, title, content, people, conversation_id, raw_data
  FROM events WHERE source = 'whatsapp' ORDER BY id
`).all();

test("Mac and backup in either order converge in place despite an edit, clock differences and a newly resolved LID", async () => {
  using mac = buildChatStorage(path, chats, [dm, { ...reply, messageType: 7 }]);
  const nightly = {
    chats: [{ jid: phone }, { jid: group, subject: "New title" }],
    messages: [
      { ...dm, chat: phone, timestamp: dm.timestamp + 1000, text: "Good afternoon", originalKeyId: dm.keyId, keyId: "EDIT" },
      { ...reply, timestamp: dm.timestamp + 1800123, reactions: [{ emoji: "👍", timestamp: dm.timestamp + 1900000, fromMe: true }] },
    ],
    lidMap: { [lid]: phone },
  };
  backup({ chats, messages: [] });
  expect((await run()).eventsAdded).toBe(2);
  const provisional = events();
  expect(provisional[0]).toMatchObject({ source_id: `${lid}:0:ONE`, conversation_id: lid, source_account: account, timestamp: new Date(dm.timestamp).toISOString() });
  expect(JSON.parse(provisional[1]!.raw_data)).toMatchObject({ origin: "mac", sender_jid: lid });
  expect(backup(nightly).imported).toBe(0);
  const completed = events();
  expect(completed.map(e => e.id)).toEqual(provisional.map(e => e.id));
  expect(completed[0]).toMatchObject({ source_id: "+447700900001:0:ONE", content: "Good afternoon", timestamp: new Date(dm.timestamp + 1000).toISOString() });
  expect(JSON.parse(completed[0]!.raw_data)).toMatchObject({ origin: "backup", key_id: "ONE", edit_key_id: "EDIT", text_data: "Good afternoon" });
  expect(JSON.parse(completed[1]!.raw_data)).toMatchObject({ origin: "backup", reactions: ["👍"], timestamp: dm.timestamp + 1800123 });
  expect(db.query("SELECT reaction_count FROM messages WHERE id=?").get(completed[1]!.id)).toEqual({ reaction_count: 1 });
  deleteSyncState(app, source.name);
  expect((await run()).eventsAdded).toBe(0);
  expect(events()).toEqual(completed);

  db.exec("DELETE FROM events WHERE source='whatsapp'");
  backup(nightly);
  const backupOnly = events();
  deleteSyncState(app, source.name);
  expect((await run()).eventsAdded).toBe(0);
  expect(events()).toEqual(backupOnly);
  const fields = ({ id: _id, ...event }: (typeof completed)[number]) => event;
  expect(backupOnly.map(fields)).toEqual(completed.map(fields));
});

test("only ordinary text in eligible chats, retrying unseen chats on a new backup even with an unchanged WAL", async () => {
  const blocked = { jid: other, disappearingSeconds: 3600 };
  const extras = [{ jid: "status@broadcast", sessionType: 2 }, { jid: "120363000000000002@newsletter" }];
  using mac = buildChatStorage(path, [...chats, blocked, ...extras], [
    dm, reply, { ...dm, keyId: "EXPIRED" }, { ...dm, chat: other },
    ...extras.map(c => ({ ...dm, chat: c.jid })),
    ...[1, 6, 10, 14, 41, 43].map(messageType => ({ ...dm, keyId: String(messageType), messageType })),
  ]);
  backup({ chats: [chats[0]!, blocked, ...extras], messages: [{ ...dm, keyId: "EXPIRED-EDIT", originalKeyId: "EXPIRED", disappearing: true }] });
  expect(await run()).toMatchObject({ eventsAdded: 1, metadata: { waiting: 1, notImported: { "disappearing:message": 1, "disappearing:chat": 1 } } });
  expect((await run()).metadata?.skipReason).toContain("next WhatsApp backup");
  appendText(mac, { ...dm, messageType: 6, keyId: "SYSTEM" });
  expect((await run()).metadata?.waiting).toBe(1);
  backup({ chats: [chats[1]!], messages: [] });
  expect((await run()).eventsAdded).toBe(1);
  mac.exec("UPDATE ZWACHATSESSION SET ZSESSIONTYPE = 4 WHERE ZSESSIONTYPE = 1");
  appendText(mac, { ...reply, keyId: "COMMUNITY" });
  appendText(mac, { ...dm, keyId: "GONE" });
  expect(await run()).toMatchObject({ eventsAdded: 0, metadata: { waiting: 1 } });
  backup({ chats: [{ jid: lid, disappearingSeconds: 60 }], messages: [] });
  expect((await run()).eventsAdded).toBe(0);
  expect(events().map(e => e.content)).toEqual([dm.text, reply.text]);
});

test("waits for a backup for the configured account and refuses to guess between accounts", async () => {
  using mac = buildChatStorage(path, chats, [dm]);
  using snapshot = buildMsgstore({ chats, messages: [] });
  importMsgstore(db, snapshot, { sourceAccount: "+447700900003", importBatch: "other" });
  expect(await run()).toMatchObject({ eventsAdded: 0, metadata: { waiting: 1 } });
  backup({ chats, messages: [] });
  insertInboxSource(app, "other-mac-test", { type: "local", local: "other", account: "+447700900003", parser: "whatsapp-backup" });
  try {
    expect((await run()).metadata?.skipReason).toContain("one enabled");
    expect(events()).toEqual([]);
  } finally {
    app.exec("DELETE FROM inbox_sources WHERE name='other-mac-test'");
  }
  expect((await run()).eventsAdded).toBe(1);
});

test("rechecks chat timers after a backup that ran while waiting to store", async () => {
  using mac = buildChatStorage(path, chats, [dm]);
  backup({ chats, messages: [] });
  const localWork = new LocalWorkGate();
  const pending = localWork.run(() => backup({ chats: [{ jid: lid, disappearingSeconds: 60 }], messages: [] }));
  const pass = syncWhatsAppMac({ localWork, config: { sources: {} }, verbose: false }, path, protectedFile, () => open);
  await pending;
  expect((await pass).eventsAdded).toBe(0);
  expect(events()).toEqual([]);
});

test("a mapping-only backup merges a provisional phone copy with an earlier LID backup", async () => {
  using mac = buildChatStorage(path, [{ jid: phone }], [{ ...dm, chat: phone }]);
  backup({ chats: [...chats, { jid: phone }], messages: [{ ...dm, timestamp: dm.timestamp + 1, text: "From backup" }] });
  expect((await run()).eventsAdded).toBe(1);
  const phoneId = events()[1]!.id;
  backup({ chats, messages: [], lidMap: { [lid]: phone } });
  expect(events()).toHaveLength(1);
  expect(events()[0]).toMatchObject({ id: phoneId, content: "From backup", source_id: "+447700900001:0:ONE" });
  expect(JSON.parse(events()[0]!.raw_data).origin).toBe("backup");
});

test("skips disputed senders and chats, including after a mapping-only backup", async () => {
  using mac = buildChatStorage(path, chats, [dm, reply, { ...reply, fromMe: true }]);
  for (const number of [phone, other]) backup({ chats, messages: [], lidMap: { [lid]: number } });
  expect(await run()).toMatchObject({ eventsAdded: 1, metadata: { notImported: { "lid-disputed": 2 } } });
  expect(events()[0]).toMatchObject({ source_id: `${group}:1:TWO` });
});

test("catches up by insertion order after days offline and folds unchanged passes hourly", async () => {
  backup({ chats, messages: [] });
  const response = await createSyncSourceRoutes("7h").request("/api/sync/sources");
  const { sources } = await response.json();
  expect(sources.find((item: { name: string }) => item.name === source.name)).toMatchObject({
    enabled: false, configured: false, effectiveIntervalMs: 60_000,
  });
  if (process.platform !== "darwin") expect(await source.canSync()).toContain("macOS");
  expect((await run()).metadata?.skipReason).toContain("link");
  const writer = buildChatStorage(path, chats, [dm]);
  expect((await run()).eventsAdded).toBe(1);
  appendText(writer, { ...dm, keyId: "IDLE" });
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  expect(statSync(path + "-wal").size).toBe(0);
  expect((await run()).eventsAdded).toBe(1);
  expect((await run()).metadata?.skipReason).toContain("No new");
  open = false;
  expect((await run()).metadata?.skipReason).toContain("isn’t open");
  writer.close();
  expect((await run()).metadata?.skipReason).toContain("isn’t open");
  open = true;
  using reopened = new Database(path);
  appendText(reopened, { ...dm, keyId: "LATE", timestamp: dm.timestamp - 5 * 86400000 });
  expect((await run()).eventsAdded).toBe(1);
  expect(events()[2]).toMatchObject({ source_id: `${lid}:0:LATE` });
  const scheduled = () => runSyncSource({
    appDb: app, source: { ...source, canSync: async () => null, sync: run }, config: { sources: {} }, scheduled: true, intervalMs: 60_000,
  });
  await scheduled();
  const { result } = await scheduled();
  expect(foundNothingNew(!!result.skipped, result.metadata)).toBe(true);
  expect(app.query("SELECT repeat_count FROM sync_log WHERE source=?").all(source.name)).toEqual([{ repeat_count: 2 }]);
});

test("reads only committed WAL rows while another process writes, without changing any file", async () => {
  backup({ chats, messages: [] });
  buildChatStorage(path, chats, []).close();
  const child = Bun.spawn([process.execPath, "-e", `
    import { Database } from "./src/db/sqlite";
    import { appendText } from "./src/platforms/whatsapp/chat-storage-fixture";
    const db = new Database(process.argv[1]);
    const message = ${JSON.stringify(dm)};
    appendText(db, message);
    db.exec("BEGIN IMMEDIATE");
    appendText(db, { ...message, keyId: "UNCOMMITTED" });
    console.log("ready");
    await Bun.stdin.text();
    db.exec("COMMIT");
    db.close();
  `, path], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    expect((await child.stdout.getReader().read()).done).toBe(false);
    const hashes = () => ["", "-wal", "-shm"].map(suffix => Bun.SHA256.hash(readFileSync(path + suffix), "hex"));
    const before = hashes();
    expect((await run()).eventsAdded).toBe(1);
    expect(hashes()).toEqual(before);
    expect(events().map(e => JSON.parse(e.raw_data).key_id)).toEqual(["ONE"]);
  } finally {
    child.stdin.end();
    expect(await child.exited).toBe(0);
  }
});

test("refuses a changed schema without advancing, and leaves WhatsApp's file alone without Full Disk Access", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [dm]);
  mac.exec("ALTER TABLE ZWAMESSAGE RENAME COLUMN ZTEXT TO ZOTHER");
  expect((await run()).error).toContain("ZWAMESSAGE.ZTEXT");
  expect(getSyncState(app, source.name)).toBeNull();
  mac.exec("ALTER TABLE ZWAMESSAGE RENAME COLUMN ZOTHER TO ZTEXT");
  chmodSync(protectedFile, 0);
  expect(await run()).toMatchObject({ skipped: true, eventsAdded: 0, metadata: { skipReason: expect.stringContaining("Full Disk Access") } });
  expect(getSyncState(app, source.name)).toBeNull();
  chmodSync(protectedFile, 0o600);
  expect((await run()).eventsAdded).toBe(1);
});
