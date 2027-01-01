import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteSyncState, getAppStateDb, getSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { getConversation } from "../../db/conversations";
import { wrapDatabase } from "../../db/pool";
import { Database } from "../../db/sqlite";
import { insertInboxSource } from "../../inbox/sources-store";
import { LocalWorkGate } from "../../jobs/local-work";
import { foundNothingNew } from "../../shared/sync-outcome";
import { createSyncSourceRoutes } from "../../api/sync-sources";
import { runSyncSource } from "../../sync/run";
import { appendText, buildChatStorage, receipt } from "./chat-storage-fixture";
import { buildMsgstore, type FixtureMessage, type Msgstore } from "./msgstore-fixture";
import { importMacMessages, importMsgstore } from "./parser";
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
  setSystemTime();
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
const scheduled = () => runSyncSource({
  appDb: app, source: { ...source, canSync: async () => null, sync: run }, config: { sources: {} }, scheduled: true, intervalMs: 60_000,
});
const events = () => db.query<{ id: number; raw_data: string; content: string }, []>(`
  SELECT id, source_id, source_account, type, timestamp, title, content, people, conversation_id, raw_data
  FROM events WHERE source = 'whatsapp' ORDER BY id
`).all();

test("Mac and backup in either order converge despite clock differences and a newly resolved LID", async () => {
  using mac = buildChatStorage(path, chats, [dm, { ...reply, messageType: 7 }]);
  const nightly = {
    chats: [{ jid: phone }, { jid: group, subject: "New title" }],
    messages: [
      { ...dm, chat: phone, timestamp: dm.timestamp + 1000, originalKeyId: dm.keyId, keyId: "EDIT" },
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
  expect(completed[0]).toMatchObject({ source_id: "+447700900001:0:ONE", content: dm.text, timestamp: new Date(dm.timestamp + 1000).toISOString() });
  expect(JSON.parse(completed[0]!.raw_data)).toMatchObject({ origin: "backup", key_id: "ONE", edit_key_id: "EDIT", text_data: dm.text });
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
  const fields = ({ id: _id, raw_data, ...event }: (typeof completed)[number]) => ({ ...event, raw: JSON.parse(raw_data) });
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

test("when neither copy has edits the number retains its text and saves the losing LID text", async () => {
  using mac = buildChatStorage(path, [{ jid: phone }], [{ ...dm, chat: phone }]);
  backup({ chats: [...chats, { jid: phone }], messages: [{ ...dm, timestamp: dm.timestamp + 1, text: "From backup" }] });
  expect((await run()).eventsAdded).toBe(1);
  const phoneId = events()[1]!.id;
  backup({ chats, messages: [], lidMap: { [lid]: phone } });
  expect(events()).toHaveLength(1);
  expect(events()[0]).toMatchObject({ id: phoneId, content: dm.text, source_id: "+447700900001:0:ONE" });
  expect(JSON.parse(events()[0]!.raw_data).origin).toBe("backup");
  expect(versions(phoneId)).toEqual(["From backup"]);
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

const versions = (id: number) => db.query<{ text: string }, [number]>(
  "SELECT raw_data->>'$.text_data' AS text FROM event_versions WHERE event_id=? ORDER BY id",
).all(id).map(row => row.text);
const recent = Date.now() - 3600000;
const own = { fromMe: true, emoji: "👍", timestamp: recent + 1000 };
const peer = { fromMe: false, sender: lid, emoji: "❤️", timestamp: recent + 2000 };
const recentDm = { ...dm, timestamp: recent };
const setReceipt = (mac: Database, blob: Uint8Array | null) =>
  mac.run("INSERT OR REPLACE INTO ZWAMESSAGEINFO VALUES (1, ?)", [blob]);

test("combines reactions sent from this Mac with other participants and counts only the owner's latest reaction", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [recentDm]);
  const local = { emoji: "🎉", timestamp: recent + 3000 };
  const later = { ...own, timestamp: recent + 4000 };
  const withdrawn = { emoji: "", timestamp: recent + 5000 };
  for (const [blob, reactions, timestamp] of [
    [receipt([], own), [own.emoji], own.timestamp],
    [receipt([peer], own), [own.emoji, peer.emoji], peer.timestamp],
    [receipt([own, peer], local), [peer.emoji, local.emoji], local.timestamp],
    [receipt([later, peer], local), [peer.emoji, later.emoji], later.timestamp],
    [receipt([later, peer], withdrawn), [peer.emoji], withdrawn.timestamp],
  ] as const) {
    setReceipt(mac, blob);
    expect((await run()).metadata?.unsupportedReactionSchema).toBeUndefined();
    const raw = events()[0]!.raw_data;
    expect(JSON.parse(raw)).toMatchObject({ reactions, mac_reactions_timestamp: timestamp });
    expect(raw).not.toContain("LOCAL-REACTION");
  }
});

test("accepts joined emoji without variation selectors and compares both spellings equally", async () => {
  const full = { ...own, emoji: "👁️‍🗨️" };
  const short = { ...own, emoji: "👁‍🗨" };
  backup({ chats, messages: [{ ...recentDm, reactions: [full] }] });
  using mac = buildChatStorage(path, chats, [{ ...recentDm, reactions: [short] }]);
  const result = await run();
  expect(result.metadata?.unsupportedReactionSchema).toBeUndefined();
  expect(result.eventsUpdated).toBe(0);
  setReceipt(mac, receipt([short, peer]));
  expect((await run()).eventsUpdated).toBe(1);
  expect(JSON.parse(events()[0]!.raw_data).reactions).toEqual([short.emoji, peer.emoji]);
  const newer = { ...full, timestamp: recent + 5000 };
  backup({ chats, messages: [{ ...recentDm, reactions: [newer, peer] }] });
  expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ reactions: [short.emoji, peer.emoji], reactions_timestamp: newer.timestamp });
});

test("reserves the Timeline writer before rechecking even an empty Mac pass", () => {
  using other = getDb();
  db.exec("PRAGMA busy_timeout = 0");
  other.exec("BEGIN IMMEDIATE");
  const store = () => importMacMessages(db, [], { sourceAccount: account, importBatch: "mac" });
  expect(store).toThrow(/locked|busy/i);
  other.exec("ROLLBACK");
  expect(store().stats.imported).toBe(0);
});

test("counts only newly skipped rows when revisiting a week of messages", async () => {
  const blocked = { jid: other, disappearingSeconds: 60 };
  backup({ chats: [...chats, blocked], messages: [] });
  using mac = buildChatStorage(path, [...chats, blocked], [recentDm, { ...recentDm, chat: other }]);
  expect((await run()).metadata?.notImported).toEqual({ "disappearing:chat": 1 });
  appendText(mac, { ...recentDm, keyId: "NEXT" });
  expect((await run()).metadata?.notImported).toEqual({});
});

test("reconciles duplicate emoji by count and ignores clock and order differences without waiting or writing", async () => {
  const third = { ...peer, sender: other, emoji: own.emoji, timestamp: recent + 3000 };
  const message = { ...reply, timestamp: recent, reactions: [own, peer, third] };
  backup({ chats, messages: [message] });
  using mac = buildChatStorage(path, chats, [{ ...message, messageType: 7 }]);
  expect((await run()).eventsUpdated).toBe(0);
  const before = events();
  const versions = () => [db.query("PRAGMA data_version").get(), app.query("SELECT total_changes()").get()];
  const initial = versions();
  setReceipt(mac, receipt([peer, { ...own, timestamp: recent + 5000 }, third]));
  const localWork = new LocalWorkGate();
  localWork.run = () => { throw new Error("quiet pass queued for local work"); };
  const quiet = await syncWhatsAppMac({ config: { sources: {} }, verbose: false, localWork }, path, protectedFile, () => true);
  expect(quiet).toMatchObject({ skipped: true, eventsUpdated: 0 });
  expect(versions()).toEqual(initial);
  expect(events()).toEqual(before);
  setReceipt(mac, receipt([{ ...own, emoji: "", timestamp: recent + 4000 }, third, peer]));
  expect((await scheduled()).result).toMatchObject({ eventsAdded: 0, eventsUpdated: 1 });
  expect(app.query("SELECT events_updated, skipped FROM sync_log WHERE source=?").get(source.name)).toEqual({ events_updated: 1, skipped: 0 });
  const event = events()[0]!;
  expect(JSON.parse(event.raw_data)).toMatchObject({ reactions: [peer.emoji, own.emoji], reactions_timestamp: third.timestamp, mac_reactions_timestamp: recent + 4000 });
  expect(event.raw_data).not.toContain(other);
  expect(event.raw_data).not.toContain("REACTION-");
  expect(db.query("SELECT reaction_count FROM messages WHERE id=?").get(event.id)).toEqual({ reaction_count: 2 });
  expect(backup({ chats, messages: [message] }).updated).toBe(0);
  expect(events()[0]).toEqual(event);
});

test("an older backup completes a Mac message without undoing an edit or reviving a removed reaction", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [{ ...recentDm, reactions: [own] }]);
  expect((await run()).eventsAdded).toBe(1);
  const first = events()[0]!;
  expect(JSON.parse(first.raw_data).reactions).toEqual(["👍"]);
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='Good afternoon'");
  setReceipt(mac, receipt([{ ...own, emoji: "", timestamp: recent + 2000 }]));
  expect(await run()).toMatchObject({ eventsAdded: 0, eventsUpdated: 1 });
  const old = { chats, messages: [{ ...recentDm, timestamp: recent + 500, reactions: [own] }] };
  expect(backup(old).updated).toBe(1);
  const complete = events()[0]!;
  expect(complete).toMatchObject({ id: first.id, content: "Good afternoon" });
  expect(JSON.parse(complete.raw_data)).toMatchObject({
    origin: "backup", timestamp: recent + 500, text_data: "Good afternoon", reactions: [], mac_reactions_timestamp: recent + 2000,
  });
  expect(backup(old).updated).toBe(0);
  expect(events()[0]).toEqual(complete);
  expect(db.query("SELECT raw_data FROM event_versions WHERE event_id=?").all(first.id)).toEqual([{ raw_data: first.raw_data }]);
  const conversation = await getConversation(wrapDatabase(db), { source: "whatsapp", sourceAccount: account, conversationId: lid });
  expect(conversation[0]).toMatchObject({ content: "Good afternoon", version_count: 1 });
  mac.exec("UPDATE ZWAMESSAGE SET ZMESSAGETYPE=14, ZTEXT=NULL");
  appendText(mac, { ...recentDm, keyId: "NEVER-STORED", text: null, messageType: 14 });
  expect(await run()).toMatchObject({ eventsUpdated: 1, eventsAdded: 0 });
  const deleted = () => db.query("SELECT source_deleted_observed_at AS observed FROM events WHERE id=?").get(first.id);
  const observed = deleted();
  expect(observed).toEqual({ observed: expect.any(String) });
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='placeholder'");
  expect((await run()).eventsUpdated).toBe(0);
  expect(deleted()).toEqual(observed);
  expect(events()).toEqual([complete]);
});

test("keeps backup keys through repeated edits, resolves the LID and accepts a later phone reaction", async () => {
  const edited = { ...recentDm, keyId: "EDIT", originalKeyId: dm.keyId, text: "First edit", reactions: [own] };
  const store = { chats, messages: [edited], lidMap: { [lid]: phone } };
  backup(store);
  using mac = buildChatStorage(path, chats, [{ ...recentDm, text: "Second edit", reactions: [peer] }]);
  expect((await run()).eventsUpdated).toBe(1);
  expect(backup(store).updated).toBe(0);
  const event = events()[0]!;
  expect(event).toMatchObject({ source_id: "+447700900001:0:ONE", content: "Second edit" });
  expect(JSON.parse(event.raw_data)).toMatchObject({ key_id: dm.keyId, edit_key_id: "EDIT", reactions: ["❤️"] });
  const same = { ...store, messages: [{ ...edited, reactions: [{ ...peer, timestamp: recent + 3000 }] }] };
  expect(backup(same).updated).toBe(1);
  expect(backup(same).updated).toBe(0);
  expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ mac_reactions_timestamp: peer.timestamp, reactions_timestamp: recent + 3000 });
  expect(backup({ ...store, messages: [{ ...edited, reactions: [{ ...own, timestamp: recent + 4000 }] }] }).updated).toBe(1);
  const after = events();
  expect(JSON.parse(after[0]!.raw_data)).toMatchObject({ reactions: ["👍"], mac_reactions_timestamp: peer.timestamp, reactions_timestamp: recent + 4000 });
  expect((await run()).eventsUpdated).toBe(0);
  expect(events()).toEqual(after);
});

test("missing, malformed and unfamiliar receipts never remove reactions or prevent texts", async () => {
  backup({ chats, messages: [{ ...recentDm, reactions: [own] }] });
  using mac = buildChatStorage(path, chats, [recentDm]);
  const original = events()[0]!;
  for (const blob of [null, receipt([peer]).slice(0, -1), receipt([{ ...own, emoji: "no" }]), new Uint8Array([8, 1]), new Uint8Array([58, 0]), new Uint8Array(1024 * 1024 + 1)]) {
    setReceipt(mac, blob);
    expect(await run()).toMatchObject({ eventsUpdated: 0, metadata: { unsupportedReactionSchema: true } });
    expect(events()[0]).toEqual(original);
  }
  expect((await run()).metadata?.unsupportedReactionSchema).toBe(true);
  mac.exec("ALTER TABLE ZWAMESSAGEINFO RENAME COLUMN ZRECEIPTINFO TO ZUNKNOWN");
  appendText(mac, { ...recentDm, keyId: "NEXT" });
  expect(await run()).toMatchObject({ eventsAdded: 1, eventsUpdated: 0, metadata: { unsupportedReactionSchema: true } });
  mac.exec("DROP TABLE ZWAMESSAGEINFO");
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='Revised' WHERE Z_PK=1");
  expect(await run()).toMatchObject({ eventsUpdated: 1, metadata: { unsupportedReactionSchema: true } });
  expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ reactions: ["👍"], reactions_timestamp: own.timestamp });
});

test("limits updates to the last week and only to chats and texts the latest backup permits", async () => {
  const old = { ...recentDm, keyId: "OLD", timestamp: Date.now() - 8 * 86400000 };
  const groupText = { ...reply, timestamp: recent };
  const blocked = { ...recentDm, chat: other };
  const ephemeral = { ...recentDm, keyId: "EPHEMERAL" };
  const all = [...chats, { jid: other }];
  const messages = [old, recentDm, groupText, blocked, ephemeral];
  backup({ chats: all, messages });
  const before = events();
  backup({ chats: [{ jid: lid }, { jid: other, disappearingSeconds: 60 }], messages: [{ ...ephemeral, disappearing: true }] });
  using mac = buildChatStorage(path, all, messages.map(m => ({ ...m, text: "Changed", reactions: [own] })));
  mac.exec("UPDATE ZWAMESSAGE SET ZMESSAGETYPE=14 WHERE Z_PK IN (3,4,5)");
  expect(await run()).toMatchObject({ eventsAdded: 0, eventsUpdated: 1 });
  expect(events().filter(e => e.content !== "Changed")).toEqual(before.filter(e => e.id !== before[1]!.id));
  expect(db.query("SELECT id FROM events WHERE source_deleted_observed_at IS NOT NULL AND source='whatsapp'").all()).toEqual([]);
});

test("a backup between comparison and storage can block an update to an existing message", async () => {
  backup({ chats, messages: [recentDm] });
  using mac = buildChatStorage(path, chats, [recentDm]);
  await run();
  const before = events();
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='Changed'");
  const localWork = new LocalWorkGate();
  const pending = localWork.run(() => backup({ chats: [{ jid: lid, disappearingSeconds: 60 }], messages: [] }));
  const pass = syncWhatsAppMac({ localWork, config: { sources: {} }, verbose: false }, path, protectedFile, () => true);
  await pending;
  expect((await pass).eventsUpdated).toBe(0);
  expect(events()).toEqual(before);
});

test("an edit ID learned later does not roll back a second edit or create another event", async () => {
  backup({ chats, messages: [recentDm] });
  using mac = buildChatStorage(path, chats, [{ ...recentDm, text: "First revision" }]);
  await run();
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='Second revision'");
  expect((await run()).eventsUpdated).toBe(1);
  const old = { chats, messages: [{ ...recentDm, keyId: "EDIT", originalKeyId: dm.keyId, text: "First revision" }] };
  expect(backup(old)).toMatchObject({ imported: 0, updated: 1 });
  expect(backup(old).updated).toBe(0);
  expect(events()).toMatchObject([{ content: "Second revision" }]);
  expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ key_id: dm.keyId, edit_key_id: "EDIT", text_data: "Second revision" });
  expect(db.query("SELECT raw_data->>'$.text_data' AS text FROM event_versions WHERE event_id=? ORDER BY id").all(events()[0]!.id))
    .toEqual([{ text: dm.text }, { text: "First revision" }]);
});

test("a LID merge carries Mac edits, removals and deletion history to the surviving number", async () => {
  const all = [...chats, { jid: phone }];
  backup({ chats: all, messages: [{ ...recentDm, timestamp: recent - 7200000, chat: phone, text: "Number copy", reactions: [own] }] });
  const id = events()[0]!.id;
  using mac = buildChatStorage(path, all, [recentDm]);
  expect((await run()).eventsAdded).toBe(1);
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='Changed'");
  setReceipt(mac, receipt([{ ...own, emoji: "" }]));
  expect((await run()).eventsUpdated).toBe(1);
  mac.exec("UPDATE ZWAMESSAGE SET ZMESSAGETYPE=14, ZTEXT=NULL");
  expect((await run()).eventsUpdated).toBe(1);
  backup({ chats: all, messages: [], lidMap: { [lid]: phone } });
  expect(events()).toMatchObject([{ id, content: "Changed" }]);
  expect(JSON.parse(events()[0]!.raw_data).reactions).toEqual([]);
  expect(db.query("SELECT source_deleted_observed_at AS observed FROM events WHERE id=?").get(id)).toEqual({ observed: expect.any(String) });
  expect(versions(id)).toEqual([dm.text, "Number copy"]);
});

test("a backup with an edit ID completes metadata but only the Mac can replace stored text", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [recentDm]);
  await run();
  const first = events()[0]!;
  const edited = { ...recentDm, text: "Phone edit", keyId: "EDIT", originalKeyId: dm.keyId, timestamp: recent + 1000 };
  expect(backup({ chats, messages: [edited] }).updated).toBe(1);
  expect(events()).toMatchObject([{ id: first.id, content: dm.text, timestamp: new Date(edited.timestamp).toISOString() }]);
  expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ text_data: dm.text, edit_key_id: "EDIT", origin: "backup" });
  expect(versions(first.id)).toEqual([]);
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='Phone edit'");
  expect((await run()).eventsUpdated).toBe(1);
  expect(versions(first.id)).toEqual([dm.text]);
  expect(backup({ chats, messages: [recentDm] }).updated).toBe(0);
  expect((await run()).eventsUpdated).toBe(0);
  expect(events()[0]!.content).toBe(edited.text);
});

test("Mac receipts advance independently of phone time, even when only the time changed", async () => {
  const phoneMessage = { ...recentDm, reactions: [{ ...own, timestamp: recent + 8000 }] };
  backup({ chats, messages: [phoneMessage] });
  using mac = buildChatStorage(path, chats, [{ ...recentDm, reactions: [peer] }]);
  expect((await run()).eventsUpdated).toBe(1);
  const raw = () => JSON.parse(events()[0]!.raw_data);
  expect(raw()).toMatchObject({ reactions: [peer.emoji], mac_reactions_timestamp: peer.timestamp, reactions_timestamp: recent + 8000 });
  setReceipt(mac, receipt([{ ...peer, timestamp: recent + 4000 }]));
  expect((await run()).eventsUpdated).toBe(1);
  expect(raw().mac_reactions_timestamp).toBe(recent + 4000);
  setReceipt(mac, receipt([{ ...own, timestamp: recent + 3000 }]));
  expect((await run()).eventsUpdated).toBe(0);
  expect(backup({ chats, messages: [phoneMessage] }).updated).toBe(0);
  expect((await run()).eventsUpdated).toBe(0);
  expect(raw().reactions).toEqual([peer.emoji]);
});

test("a newer phone reaction completes a Mac event and survives the same Mac receipt on every replay", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [{ ...recentDm, reactions: [own] }]);
  await run();
  const newer = { chats, messages: [{ ...recentDm, reactions: [peer] }] };
  expect(backup(newer).updated).toBe(1);
  const after = events();
  expect(JSON.parse(after[0]!.raw_data)).toMatchObject({
    reactions: [peer.emoji], reactions_timestamp: peer.timestamp, mac_reactions_timestamp: own.timestamp,
  });
  expect((await run()).eventsUpdated).toBe(0);
  setReceipt(mac, receipt([own]));
  expect((await run()).eventsUpdated).toBe(0);
  expect(backup(newer).updated).toBe(0);
  expect(events()).toEqual(after);
});

test("a queued receipt cannot supersede a later receipt applied before the gate opens", async () => {
  backup({ chats, messages: [recentDm] });
  using mac = buildChatStorage(path, chats, [{ ...recentDm, reactions: [own] }]);
  const localWork = new LocalWorkGate();
  const ahead = localWork.run(async () => {
    setReceipt(mac, receipt([peer]));
    expect((await run()).eventsUpdated).toBe(1);
  });
  const pass = syncWhatsAppMac({ localWork, config: { sources: {} }, verbose: false }, path, protectedFile, () => true);
  await ahead;
  expect((await pass).eventsUpdated).toBe(0);
  expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ reactions: [peer.emoji], mac_reactions_timestamp: peer.timestamp });
});

test("same-key edits, reactions and deletions require a message time within one hour", async () => {
  const close = { ...recentDm, keyId: "CLOSE" };
  backup({ chats, messages: [recentDm, close] });
  using mac = buildChatStorage(path, chats, [
    { ...recentDm, timestamp: recent + 3600001, text: "Collision", reactions: [own] },
    { ...close, timestamp: recent + 3600000, text: "Revised" },
  ]);
  const before = events()[0];
  expect((await run()).eventsUpdated).toBe(1);
  expect(events()[0]).toEqual(before);
  expect(events()[1]?.content).toBe("Revised");
  mac.exec("UPDATE ZWAMESSAGE SET ZMESSAGETYPE=14 WHERE Z_PK=1");
  expect((await run()).eventsUpdated).toBe(0);
  expect(db.query("SELECT source_deleted_observed_at FROM events WHERE id=?").get(before!.id)).toEqual({ source_deleted_observed_at: null });
});

test("a backup completes the same Mac key even when its time differs by hours", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [recentDm]);
  await run();
  const id = events()[0]!.id;
  const timestamp = recent - 7200000;
  expect(backup({ chats, messages: [{ ...recentDm, timestamp }] }).updated).toBe(1);
  expect(events()).toMatchObject([{ id, timestamp: new Date(timestamp).toISOString() }]);
  expect(JSON.parse(events()[0]!.raw_data).origin).toBe("backup");
});

test("incoming group senders conflict only when their known numbers or LIDs disagree", async () => {
  const byLid = { ...reply, timestamp: recent };
  const byPhone = { ...byLid, sender: phone, keyId: "NUMBER" };
  const unknown = { ...byPhone, keyId: "UNMAPPED" };
  backup({ chats, messages: [byLid, byPhone, unknown] });
  const before = events();
  using mac = buildChatStorage(path, chats, [
    { ...byLid, sender: "100000000000002@lid", text: "Collision", reactions: [own] },
    { ...byPhone, sender: other, text: null, messageType: 14 },
    { ...unknown, sender: lid, text: "Allowed" },
  ]);
  expect((await run()).eventsUpdated).toBe(1);
  expect(events().slice(0, 2)).toEqual(before.slice(0, 2));
  expect(events()[2]?.content).toBe("Allowed");
  expect(db.query("SELECT id FROM events WHERE source='whatsapp' AND source_deleted_observed_at IS NOT NULL").all()).toEqual([]);
});

test("only the highest Mac row updates a stored event and a text already deleted never enters Timeline", async () => {
  backup({ chats, messages: [recentDm] });
  const fresh = { ...recentDm, keyId: "FRESH" };
  using mac = buildChatStorage(path, chats, [
    { ...recentDm, text: "Intermediate", reactions: [own] },
    { ...recentDm, text: "Latest", reactions: [peer] },
    fresh, { ...fresh, text: null, messageType: 14 },
    { ...fresh, keyId: "REVERSE", text: null, messageType: 14 }, { ...fresh, keyId: "REVERSE" },
  ]);
  expect(await run()).toMatchObject({ eventsAdded: 0, eventsUpdated: 1 });
  const after = events();
  expect(after).toMatchObject([{ content: "Latest" }]);
  expect(JSON.parse(after[0]!.raw_data).reactions).toEqual([peer.emoji]);
  expect(versions(after[0]!.id)).toEqual([dm.text]);
  mac.exec("UPDATE ZWAMESSAGE SET ZTEXT='Even older' WHERE Z_PK=1");
  expect((await run()).eventsUpdated).toBe(0);
  expect(events()).toEqual(after);
});

test("a disappearing message stays excluded after expiry, even when its LID later resolves", async () => {
  backup({ chats, messages: [{ ...recentDm, disappearing: true }] });
  backup({ chats, messages: [], lidMap: { [lid]: phone } });
  using mac = buildChatStorage(path, [{ jid: phone }], [{ ...recentDm, chat: phone, reactions: [own] }]);
  expect((await run()).eventsAdded).toBe(0);
  expect(events()).toEqual([]);
});

test("rechecks a deletion after a backup restores the text without a change to the Mac store", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [{ ...recentDm, messageType: 14, text: null }]);
  expect((await run()).eventsAdded).toBe(0);
  backup({ chats, messages: [recentDm] });
  expect((await run()).eventsUpdated).toBe(1);
  const deleted = db.query("SELECT source_deleted_observed_at AS observed, content FROM events WHERE source='whatsapp'").get();
  expect(deleted).toEqual({ observed: expect.any(String), content: dm.text });
  expect(backup({ chats, messages: [recentDm] }).updated).toBe(0);
  expect((await run()).eventsUpdated).toBe(0);
});

test.each([true, false])("merges the most recent edit and receipt independently (LID edited last: %s)", async lidLast => {
  const all = [...chats, { jid: phone }];
  const number = { ...recentDm, chat: phone, text: "Number original" };
  backup({ chats: all, messages: [recentDm, number] });
  const id = events()[1]!.id;
  using mac = buildChatStorage(path, all, [recentDm, number]);
  await run();
  for (const [index, isLid] of [!lidLast, lidLast].entries()) {
    setSystemTime(new Date(recent + 10000 + index * 1000));
    const pk = isLid ? 1 : 2;
    mac.run("UPDATE ZWAMESSAGE SET ZTEXT=? WHERE Z_PK=?", [isLid ? "LID edit" : "Number edit", pk]);
    mac.run("INSERT INTO ZWAMESSAGEINFO VALUES (?, ?)", [pk, receipt([index ? own : peer])]);
    expect((await run()).eventsUpdated).toBe(1);
  }
  mac.exec("UPDATE ZWAMESSAGE SET ZMESSAGETYPE=14 WHERE Z_PK=2");
  await run();
  const mapping = { chats: all, messages: [], lidMap: { [lid]: phone } };
  backup(mapping);
  const after = events();
  const winner = lidLast ? "LID edit" : "Number edit";
  expect(after).toMatchObject([{ id, content: winner }]);
  expect(JSON.parse(after[0]!.raw_data)).toMatchObject({ text_data: winner, reactions: [peer.emoji], mac_reactions_timestamp: peer.timestamp });
  expect(versions(id).sort()).toEqual([dm.text, number.text, lidLast ? "Number edit" : "LID edit"].sort());
  expect(db.query("SELECT source_deleted_observed_at AS observed FROM events WHERE id=?").get(id)).toEqual({ observed: expect.any(String) });
  expect(backup(mapping).updated).toBe(0);
  expect((await run()).eventsUpdated).toBe(0);
  expect(events()).toEqual(after);
});

test("the backup supplies the sender for a matching Mac group key", async () => {
  backup({ chats, messages: [] });
  using mac = buildChatStorage(path, chats, [{ ...reply, timestamp: recent }]);
  await run();
  const id = events()[0]!.id;
  const message = { ...reply, sender: phone, timestamp: recent, reactions: [own] };
  const result = backup({ chats, messages: [message], lidMap: { "100000000000002@lid": phone } });
  expect(result.updated).toBe(1);
  expect(events()).toMatchObject([{ id, people: JSON.stringify(["phone:+447700900001", `phone:${account}`]) }]);
  expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ origin: "backup", sender_phone_jid: phone, reactions: [own.emoji] });
});
