import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "../../db/sqlite";
import { initDb } from "../../db/schema";
import { buildMsgstore, type FixtureMessage, type Msgstore } from "./msgstore-fixture";
import { importMsgstore, inspectMsgstore, openMsgstore } from "./parser";

const OWNER = "+447700900000";
const ALICE = "447700900001@s.whatsapp.net";
const BOB = "447700900002@s.whatsapp.net";
const BOB_LID = "100000000000002@lid";
const CAROL_LID = "100000000000003@lid";
const GROUP = "120363000000000001@g.us";
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);

let key = 0;
function msg(fields: Omit<FixtureMessage, "keyId" | "timestamp"> & Partial<FixtureMessage>): FixtureMessage {
  key++;
  return { keyId: `3EB0${String(key).padStart(4, "0")}`, timestamp: T0 + key * 1000, ...fields };
}

/** Alice by number, Bob by a mapped LID, Carol by an unmapped LID, one group, and rows the importer leaves out. */
function store(): Msgstore {
  key = 0;
  return {
    chats: [
      { jid: ALICE },
      { jid: BOB_LID },
      { jid: CAROL_LID },
      { jid: GROUP, subject: "Book club" },
      { jid: "status@broadcast" },
      { jid: "120363000000000009@newsletter" },
    ],
    lidMap: { [BOB_LID]: BOB },
    messages: [
      msg({ chat: ALICE, fromMe: false, text: "hi from Alice" }),
      msg({ chat: ALICE, fromMe: true, text: "hi Alice" }),
      msg({ chat: BOB_LID, fromMe: false, text: "Bob via LID" }),
      msg({ chat: CAROL_LID, fromMe: false, text: "Carol, unmapped" }),
      msg({ chat: GROUP, fromMe: false, sender: ALICE, text: "chapter 3?" }),
      msg({ chat: GROUP, fromMe: false, sender: BOB_LID, text: "yes" }),
      msg({ chat: GROUP, fromMe: false, sender: CAROL_LID, text: "same" }),
      msg({ chat: GROUP, fromMe: true, text: "see you Thursday" }),
      msg({ chat: GROUP, fromMe: false, sender: ALICE, text: null, messageType: 1 }),
      msg({ chat: GROUP, fromMe: false, sender: ALICE, text: null, messageType: 99 }),
      msg({ chat: GROUP, fromMe: false, text: null, system: true }),
      msg({ chat: "status@broadcast", fromMe: false, sender: ALICE, text: "my status" }),
      msg({ chat: "120363000000000009@newsletter", fromMe: false, text: "channel post" }),
    ],
  };
}

interface EventRow {
  source_id: string;
  type: string;
  timestamp: string;
  title: string;
  content: string;
  people: string;
  conversation_id: string;
}

describe("whatsapp parser", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    initDb(db);
  });
  afterEach(() => db.close());

  const run = (msgstore: Database) => importMsgstore(db, msgstore, { sourceAccount: OWNER, importBatch: "test" });
  const rows = () =>
    db
      .prepare("SELECT source_id, type, timestamp, title, content, people, conversation_id FROM events WHERE source = 'whatsapp' ORDER BY timestamp")
      .all() as EventRow[];

  it("imports text from one-to-one chats and groups with phone and LID identities", () => {
    const stats = run(buildMsgstore(store()));
    expect(stats).toEqual({
      imported: 8,
      callsAvailable: 0,
      existing: 0,
      updated: 0,
      identities: 4,
      disputedLids: 0,
      notImported: { "type:image": 1, "type:unknown:99": 1, system: 1, "chat:broadcast": 1, "chat:newsletter": 1 },
    });
    expect(
      rows().map((r) => [r.source_id, r.type, r.title, r.content, JSON.parse(r.people), r.conversation_id]),
    ).toEqual([
      [`+447700900001:0:3EB00001`, "message:dm", "+447700900001", "hi from Alice", ["phone:+447700900001", `phone:${OWNER}`], "+447700900001"],
      [`+447700900001:1:3EB00002`, "message:dm", "+447700900001", "hi Alice", [`phone:${OWNER}`, "phone:+447700900001"], "+447700900001"],
      [`+447700900002:0:3EB00003`, "message:dm", "+447700900002", "Bob via LID", ["phone:+447700900002", `phone:${OWNER}`], "+447700900002"],
      [`${CAROL_LID}:0:3EB00004`, "message:dm", CAROL_LID, "Carol, unmapped", ["whatsapp:lid:100000000000003", `phone:${OWNER}`], CAROL_LID],
      [`${GROUP}:0:3EB00005`, "message:group", "Book club", "chapter 3?", ["phone:+447700900001", `phone:${OWNER}`], GROUP],
      [`${GROUP}:0:3EB00006`, "message:group", "Book club", "yes", ["phone:+447700900002", `phone:${OWNER}`], GROUP],
      [`${GROUP}:0:3EB00007`, "message:group", "Book club", "same", ["whatsapp:lid:100000000000003", `phone:${OWNER}`], GROUP],
      [`${GROUP}:1:3EB00008`, "message:group", "Book club", "see you Thursday", [`phone:${OWNER}`], GROUP],
    ]);
    expect(rows()[0]?.timestamp).toBe(new Date(T0 + 1000).toISOString());
    const identities = db.prepare("SELECT platform, platform_id FROM identities ORDER BY platform, platform_id").all();
    expect(identities).toEqual([
      { platform: "phone", platform_id: OWNER },
      { platform: "phone", platform_id: "+447700900001" },
      { platform: "phone", platform_id: "+447700900002" },
      { platform: "whatsapp", platform_id: "lid:100000000000003" },
    ]);
  });

  it("keeps the caller, interval and message key when a call's LID later resolves", () => {
    const first = buildMsgstore({
      chats: [{ jid: BOB_LID }],
      messages: [{ chat: BOB_LID, fromMe: false, keyId: "call1", timestamp: T0, text: null, callSeconds: 135 }],
    });
    expect(run(first)).toMatchObject({ imported: 1, callsAvailable: 0 });
    expect(rows()[0]?.conversation_id).toBe(BOB_LID);
    expect(run(buildMsgstore({ chats: [], messages: [], lidMap: { [BOB_LID]: BOB } }))).toMatchObject({ updated: 1, callsAvailable: 1 });
    expect(run(first)).toMatchObject({ imported: 0, callsAvailable: 0, existing: 1 });
    expect(rows()).toMatchObject([{
      source_id: "+447700900002:0:call1", type: "message:dm:call", conversation_id: "+447700900002",
      people: JSON.stringify(["phone:+447700900002", `phone:${OWNER}`]), timestamp: new Date(T0).toISOString(),
    }]);
    expect(db.query("SELECT duration_ms, end_timestamp FROM events").get()).toEqual({
      duration_ms: 135_000, end_timestamp: new Date(T0 + 135_000).toISOString(),
    });
  });

  it("requires a connected direct call and respects disappearing messages", () => {
    const direct = { chat: ALICE, fromMe: true, text: null, callSeconds: 90 };
    const backup = buildMsgstore({
      chats: [{ jid: ALICE }, { jid: BOB, disappearingSeconds: 300 }, { jid: GROUP }],
      messages: [
        msg({ ...direct, callSeconds: 0 }), msg({ ...direct, callSeconds: -1 }), msg({ ...direct, chat: GROUP }),
        msg({ ...direct, disappearing: true }), msg({ ...direct, chat: BOB }),
        msg(direct), msg(direct), msg(direct),
      ],
    });
    backup.exec("UPDATE call_log SET group_jid_row_id = 2 WHERE _id = 6");
    backup.exec("UPDATE call_log SET timestamp = timestamp + 1 WHERE _id = 7");
    backup.exec("UPDATE call_log SET from_me = 0 WHERE _id = 8");
    expect(run(backup)).toMatchObject({
      imported: 0, callsAvailable: 0,
      notImported: { "call:unanswered": 1, "call:invalid-duration": 1, "call:no-direct-log": 4, "disappearing:message": 1, "disappearing:chat": 1 },
    });
  });

  it("accepts a text-only snapshot but checks the columns of an included call log", () => {
    expect(run(buildMsgstore(store(), { omit: ["message_call_log", "call_log"] }))).toMatchObject({ imported: 8, callsAvailable: 0 });
    expect(() => run(buildMsgstore(store(), { omit: ["call_log.duration"] }))).toThrow("missing call_log.duration");
  });

  it("adds nothing when the same snapshot, or a later one, is imported again", () => {
    run(buildMsgstore(store()));
    const later = store();
    later.messages = [...later.messages, msg({ chat: ALICE, fromMe: false, text: "one more" })];
    const stats = run(buildMsgstore(later));
    expect(stats.imported).toBe(1);
    expect(stats.existing).toBe(8);
    expect(rows()).toHaveLength(9);
  });

  it("moves a LID's earlier messages to their number once a later snapshot maps it", () => {
    const first = store();
    run(buildMsgstore(first));
    const later = store();
    later.lidMap = { ...later.lidMap, [CAROL_LID]: "447700900003@s.whatsapp.net" };
    later.messages = [...later.messages, msg({ chat: CAROL_LID, fromMe: false, text: "Carol again" })];
    const stats = run(buildMsgstore(later));
    // Carol's DM message and her group message.
    expect(stats).toMatchObject({ imported: 1, updated: 2, existing: 8 });
    const carol = rows().filter((r) => r.content.startsWith("Carol"));
    expect(carol.map((r) => [r.source_id, r.title, r.conversation_id, JSON.parse(r.people)[0]])).toEqual([
      ["+447700900003:0:3EB00004", "+447700900003", "+447700900003", "phone:+447700900003"],
      ["+447700900003:0:3EB00014", "+447700900003", "+447700900003", "phone:+447700900003"],
    ]);
    const group = rows().find((r) => r.content === "same");
    expect(group && [group.title, JSON.parse(group.people)[0]]).toEqual(["Book club", "phone:+447700900003"]);
    expect(run(buildMsgstore(later))).toMatchObject({ imported: 0, updated: 0, existing: 9 });
    // Replaying the older, unmapped snapshot finds the stored mapping: nothing is added or undone.
    expect(run(buildMsgstore(first))).toMatchObject({ imported: 0, updated: 0, existing: 8 });
    expect(rows()).toHaveLength(9);
    expect(new Set(rows().filter((r) => r.content.startsWith("Carol")).map((r) => r.conversation_id))).toEqual(new Set(["+447700900003"]));
  });

  describe("keeps one event per message when a chat or sender changes form between snapshots", () => {
    const ALICE_LID = "100000000000001@lid";
    const DAVE = "447700900004@s.whatsapp.net";
    const DAVE_LID = "100000000000004@lid";
    const dm = (chat: string, ...keys: string[]): FixtureMessage[] =>
      keys.map((keyId, i) => ({ chat, fromMe: i % 2 === 1, keyId, timestamp: T0 + i * 1000, text: `message ${keyId}` }));
    const snapshot = (chat: string, keys: string[], lidMap: Record<string, string> = {}): Database =>
      buildMsgstore({ chats: [{ jid: chat }], messages: dm(chat, ...keys), lidMap });
    const ids = () => rows().map((r) => [r.source_id, r.conversation_id, JSON.parse(r.people)]);

    it("number, then LID", () => {
      run(snapshot(ALICE, ["K1", "K2"]));
      expect(run(snapshot(ALICE_LID, ["K1", "K2", "K3"], { [ALICE_LID]: ALICE }))).toMatchObject({ imported: 1, existing: 2 });
      expect(ids()).toEqual([
        ["+447700900001:0:K1", "+447700900001", ["phone:+447700900001", `phone:${OWNER}`]],
        ["+447700900001:1:K2", "+447700900001", [`phone:${OWNER}`, "phone:+447700900001"]],
        ["+447700900001:0:K3", "+447700900001", ["phone:+447700900001", `phone:${OWNER}`]],
      ]);
    });

    it("mapped LID, then number", () => {
      run(snapshot(ALICE_LID, ["K1", "K2"], { [ALICE_LID]: ALICE }));
      expect(run(snapshot(ALICE, ["K1", "K2"]))).toMatchObject({ imported: 0, existing: 2 });
      expect(rows().map((r) => r.source_id)).toEqual(["+447700900001:0:K1", "+447700900001:1:K2"]);
    });

    it("unmapped LID, then number with the mapping, then the unmapped snapshot again", () => {
      const unmapped = () => snapshot(DAVE_LID, ["K1", "K2"]);
      run(unmapped());
      expect(rows().map((r) => r.source_id)).toEqual([`${DAVE_LID}:0:K1`, `${DAVE_LID}:1:K2`]);
      expect(run(snapshot(DAVE, ["K1", "K2"], { [DAVE_LID]: DAVE }))).toMatchObject({ imported: 0, updated: 2, existing: 2 });
      const moved = ids();
      expect(moved).toEqual([
        ["+447700900004:0:K1", "+447700900004", ["phone:+447700900004", `phone:${OWNER}`]],
        ["+447700900004:1:K2", "+447700900004", [`phone:${OWNER}`, "phone:+447700900004"]],
      ]);
      // The older snapshot resolves through the mapping already stored.
      expect(run(unmapped())).toMatchObject({ imported: 0, updated: 0, existing: 2 });
      expect(ids()).toEqual(moved);
    });

    it("unmapped LID, then number with no mapping, then a snapshot that maps them", () => {
      run(snapshot(DAVE_LID, ["K1"]));
      // Nothing links the two forms yet, so the message is stored under each.
      run(snapshot(DAVE, ["K1"]));
      expect(rows().map((r) => r.source_id)).toEqual([`${DAVE_LID}:0:K1`, "+447700900004:0:K1"]);
      expect(run(snapshot(DAVE_LID, ["K1"], { [DAVE_LID]: DAVE }))).toMatchObject({ imported: 0, updated: 1 });
      expect(rows().map((r) => r.source_id)).toEqual(["+447700900004:0:K1"]);
    });

    it("number, then mapped LID, then the LID unmapped", () => {
      run(snapshot(ALICE, ["K1"]));
      run(snapshot(ALICE_LID, ["K1"], { [ALICE_LID]: ALICE }));
      expect(run(snapshot(ALICE_LID, ["K1"]))).toMatchObject({ imported: 0, existing: 1 });
      expect(rows().map((r) => r.source_id)).toEqual(["+447700900001:0:K1"]);
    });

    it("moves stored messages a later snapshot no longer holds once it maps their LID", () => {
      run(snapshot(DAVE_LID, ["K1"]));
      run(buildMsgstore({ chats: [{ jid: GROUP }], messages: [{ chat: GROUP, fromMe: false, sender: DAVE_LID, keyId: "G1", timestamp: T0, text: "hi" }] }));
      // The phone has since deleted both messages, but now maps the LID.
      expect(run(buildMsgstore({ chats: [{ jid: DAVE }], messages: [], lidMap: { [DAVE_LID]: DAVE } }))).toMatchObject({ updated: 2 });
      expect(ids()).toEqual([
        ["+447700900004:0:K1", "+447700900004", ["phone:+447700900004", `phone:${OWNER}`]],
        [`${GROUP}:0:G1`, GROUP, ["phone:+447700900004", `phone:${OWNER}`]],
      ]);
      expect(db.prepare("SELECT event_count FROM identities WHERE platform = 'phone' AND platform_id = '+447700900004'").get()).toEqual({ event_count: 2 });
    });

    it("keeps stored messages and skips new ones when a LID changes number", () => {
      run(snapshot(ALICE_LID, ["K1"], { [ALICE_LID]: ALICE }));
      const stats = run(snapshot(ALICE_LID, ["K1", "K2"], { [ALICE_LID]: BOB }));
      expect(stats).toMatchObject({ disputedLids: 1, imported: 0, notImported: { "lid-disputed": 2 } });
      expect(ids()).toEqual([["+447700900001:0:K1", "+447700900001", ["phone:+447700900001", `phone:${OWNER}`]]]);
      // The older backup again, and the same messages under Bob's number, change nothing already stored.
      run(snapshot(ALICE_LID, ["K1"], { [ALICE_LID]: ALICE }));
      expect(rows()).toHaveLength(1);
    });

    it("skips messages under either LID when a number changes LID, but not those under the number", () => {
      run(snapshot(ALICE_LID, ["K1"], { [ALICE_LID]: ALICE }));
      const stats = run(
        buildMsgstore({
          chats: [{ jid: DAVE_LID }, { jid: ALICE }],
          messages: [...dm(DAVE_LID, "K2"), { chat: ALICE, fromMe: false, keyId: "K3", timestamp: T0 + 5000, text: "by number" }],
          lidMap: { [DAVE_LID]: ALICE },
        }),
      );
      expect(stats).toMatchObject({ disputedLids: 2, imported: 1, notImported: { "lid-disputed": 1 } });
      expect(run(snapshot(ALICE_LID, ["K4"]))).toMatchObject({ imported: 0, notImported: { "lid-disputed": 1 } });
      expect(rows().map((r) => r.source_id)).toEqual(["+447700900001:0:K1", "+447700900001:0:K3"]);
    });

    it("moves nothing onto a number another LID also claims, in either order or across backups", () => {
      const P = "447700900005@s.whatsapp.net";
      const Q = "447700900006@s.whatsapp.net";
      const A_LID = "100000000000005@lid";
      const B_LID = "100000000000006@lid";
      const empty = (lidMap: Record<string, string>) => buildMsgstore({ chats: [], messages: [], lidMap });
      const orders: Record<string, string>[][] = [[{ [A_LID]: Q, [B_LID]: Q }], [{ [B_LID]: Q, [A_LID]: Q }], [{ [A_LID]: Q }, { [B_LID]: Q }]];
      for (const later of orders) {
        db.exec("DELETE FROM events; DELETE FROM whatsapp_lid_map");
        run(empty({ [A_LID]: P }));
        run(snapshot(B_LID, ["K1"]));
        const stats = later.map((lidMap) => run(empty(lidMap))).at(-1);
        expect(stats).toMatchObject({ updated: 0, disputedLids: 2 });
        expect(rows().map((r) => r.source_id)).toEqual([`${B_LID}:0:K1`]);
      }
    });

    it("never merges a LID's message into a different one that shares its key under the mapped number", () => {
      const at = (chat: string, timestamp: number, text: string, lidMap: Record<string, string> = {}) =>
        buildMsgstore({ chats: [{ jid: chat }], messages: [{ chat, fromMe: false, keyId: "K1", timestamp, text }], lidMap });
      run(at(DAVE_LID, T0, "under the LID"));
      run(at(DAVE, T0 + 60_000, "under the number"));
      // A mapping-only backup maps the LID to that number: the two messages differ in time, so both stay.
      run(buildMsgstore({ chats: [], messages: [], lidMap: { [DAVE_LID]: DAVE } }));
      expect(rows().map((r) => r.content)).toEqual(["under the LID", "under the number"]);
      // The LID's message arriving under the mapping is counted, not lost into the other.
      expect(run(at(DAVE_LID, T0, "under the LID", { [DAVE_LID]: DAVE })).notImported).toEqual({ "key-collision": 1 });
      expect(rows()).toHaveLength(2);
    });

    it("doesn't import a disputed LID's stored message again when it comes back under the other number", () => {
      const Q = "447700900006@s.whatsapp.net";
      run(snapshot(DAVE_LID, ["K1"], { [DAVE_LID]: DAVE }));
      run(buildMsgstore({ chats: [], messages: [], lidMap: { [DAVE_LID]: Q } }));
      expect(run(snapshot(Q, ["K1"]))).toMatchObject({ imported: 0, existing: 1 });
      expect(rows().map((r) => r.source_id)).toEqual(["+447700900004:0:K1"]);
      // A different message under that number is still imported.
      expect(run(snapshot(Q, ["K1", "K2"]))).toMatchObject({ imported: 1 });
    });

    it("imports a message by number that shares key and time with one stored from the other number's own chat", () => {
      const Q = "447700900006@s.whatsapp.net";
      run(snapshot(DAVE, ["K1"]));
      run(buildMsgstore({ chats: [], messages: [], lidMap: { [DAVE_LID]: DAVE } }));
      run(buildMsgstore({ chats: [], messages: [], lidMap: { [DAVE_LID]: Q } }));
      expect(run(snapshot(Q, ["K1"]))).toMatchObject({ imported: 1 });
      expect(rows().map((r) => r.source_id)).toEqual(["+447700900004:0:K1", "+447700900006:0:K1"]);
    });

    it("a group sender by number, mapped LID, unmapped LID and number again", () => {
      const group = (sender: string, lidMap: Record<string, string> = {}, keyId = "K1") =>
        buildMsgstore({
          chats: [{ jid: GROUP, subject: "Book club" }],
          messages: [{ chat: GROUP, fromMe: false, sender, keyId, timestamp: T0, text: "hello" }],
          lidMap,
        });
      run(group(ALICE));
      run(group(ALICE_LID, { [ALICE_LID]: ALICE }));
      run(group(ALICE_LID));
      run(group(ALICE));
      expect(ids()).toEqual([[`${GROUP}:0:K1`, GROUP, ["phone:+447700900001", `phone:${OWNER}`]]]);
    });

    it("a group sender by unmapped LID, then by number", () => {
      run(buildMsgstore({ chats: [{ jid: GROUP }], messages: [{ chat: GROUP, fromMe: false, sender: DAVE_LID, keyId: "K1", timestamp: T0, text: "hi" }] }));
      expect(ids()).toEqual([[`${GROUP}:0:K1`, GROUP, ["whatsapp:lid:100000000000004", `phone:${OWNER}`]]]);
      // The message key is the same message, so its sender is the same person.
      run(buildMsgstore({ chats: [{ jid: GROUP }], messages: [{ chat: GROUP, fromMe: false, sender: DAVE, keyId: "K1", timestamp: T0, text: "hi" }] }));
      expect(ids()).toEqual([[`${GROUP}:0:K1`, GROUP, ["phone:+447700900004", `phone:${OWNER}`]]]);
    });
  });

  it("leaves out chats with disappearing messages on and messages sent while they were", () => {
    const counts = run(
      buildMsgstore({
        chats: [{ jid: ALICE }, { jid: BOB, disappearingSeconds: 604800 }],
        messages: [
          { chat: ALICE, fromMe: false, keyId: "K1", timestamp: T0, text: "kept" },
          { chat: ALICE, fromMe: false, keyId: "K2", timestamp: T0 + 1, text: "sent with the timer on", disappearing: true },
          { chat: BOB, fromMe: false, keyId: "K3", timestamp: T0 + 2, text: "before the timer" },
          { chat: BOB, fromMe: true, keyId: "K4", timestamp: T0 + 3, text: "after the timer", disappearing: true },
        ],
      }),
    );
    expect(counts).toMatchObject({ imported: 1, notImported: { "disappearing:message": 1, "disappearing:chat": 2 } });
    expect(rows().map((r) => r.content)).toEqual(["kept"]);
  });

  it("leaves out a chat whose disappearing-messages timer it doesn't understand", () => {
    const msgstore = buildMsgstore({ chats: [{ jid: ALICE }], messages: [{ chat: ALICE, fromMe: false, keyId: "K1", timestamp: T0, text: "hi" }] });
    msgstore.exec("UPDATE chat SET ephemeral_expiration = '86400'");
    expect(run(msgstore)).toMatchObject({ imported: 0, notImported: { "disappearing:invalid": 1 } });
  });

  it("names the non-text types public references identify, and counts the rest as unknown", () => {
    const messages: FixtureMessage[] = [3, 4, 7, 9, 16, 118].map((messageType, i) => ({ chat: ALICE, fromMe: false, keyId: `K${i}`, timestamp: T0, text: null, messageType }));
    expect(run(buildMsgstore({ chats: [{ jid: ALICE }], messages })).notImported).toEqual({
      "type:video": 1,
      "type:contact-card": 1,
      "type:system": 1,
      "type:document": 1,
      "type:live-location": 1,
      "type:unknown:118": 1,
    });
  });

  it("counts blank text, WhatsApp's own JID and timestamps in seconds as not imported", () => {
    const counts = run(
      buildMsgstore({
        chats: [{ jid: ALICE }, { jid: "0@s.whatsapp.net" }],
        messages: [
          { chat: ALICE, fromMe: false, keyId: "K1", timestamp: T0, text: " \n\t" },
          { chat: ALICE, fromMe: false, keyId: "K2", timestamp: Math.floor(T0 / 1000), text: "in seconds" },
          { chat: "0@s.whatsapp.net", fromMe: false, keyId: "K3", timestamp: T0, text: "from WhatsApp" },
        ],
      }),
    );
    expect(counts).toMatchObject({ imported: 0, notImported: { "no-text": 1, "invalid-timestamp": 1, "unsupported-jid": 1 } });
    expect(db.prepare("SELECT platform_id FROM identities").all()).toEqual([{ platform_id: OWNER }]);
  });

  it("counts rows with an invalid direction, timestamp or type, or an unknown chat kind, by fixed reasons", () => {
    const msgstore = buildMsgstore(store());
    msgstore.exec("UPDATE message SET from_me = 2 WHERE key_id = '3EB00001'");
    msgstore.exec("UPDATE message SET from_me = NULL WHERE key_id = '3EB00002'");
    msgstore.exec("UPDATE message SET timestamp = 9000000000000000 WHERE key_id = '3EB00003'");
    msgstore.exec("UPDATE message SET message_type = 'hello Alice' WHERE key_id = '3EB00004'");
    msgstore.exec("UPDATE jid SET raw_string = '447700900009@secret.example.com' WHERE raw_string LIKE '%@newsletter'");
    const stats = run(msgstore);
    expect(stats.imported).toBe(4);
    expect(stats.notImported).toMatchObject({ "invalid-direction": 2, "invalid-timestamp": 1, "type:invalid": 1, "chat:other": 1 });
    // Reasons are stored as metadata keys, so they never carry the database's text.
    expect(JSON.stringify(stats.notImported)).not.toMatch(/hello|example|447700900009/);
  });

  it("refuses a database missing a column it reads, naming every one missing", () => {
    expect(() => run(buildMsgstore(store(), { omit: ["message.text_data", "jid_map"] }))).toThrow(
      "Unsupported WhatsApp database: missing message.text_data, jid_map.lid_row_id, jid_map.jid_row_id",
    );
    expect(rows()).toHaveLength(0);
  });

  it("takes the account only as + and digits, trimmed, without echoing it", () => {
    for (const account of [" ", "447700900000", "+44 7700 900000", "+447700900000x"]) {
      let message = "";
      try {
        importMsgstore(db, buildMsgstore(store()), { sourceAccount: account, importBatch: "test" });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("WhatsApp account must be the owner's number as + and digits");
      expect(message).not.toContain("7700 900000");
    }
    expect(rows()).toHaveLength(0);
    importMsgstore(db, buildMsgstore(store()), { sourceAccount: `${OWNER} `, importBatch: "test" });
    expect(run(buildMsgstore(store()))).toMatchObject({ imported: 0, existing: 8 });
    expect(db.prepare("SELECT DISTINCT source_account FROM events").all()).toEqual([{ source_account: OWNER }]);
  });

  it("inspects shape only: version, tables, columns and counts, never content or numbers", () => {
    const msgstore = buildMsgstore(store());
    msgstore.exec("PRAGMA user_version = 7");
    const report = inspectMsgstore(msgstore);
    expect(report).toBe(
      [
        "user_version: 7",
        "call_log (0 rows): _id, jid_row_id, from_me, timestamp, duration, video_call, group_jid_row_id, call_type",
        "chat (6 rows): _id, jid_row_id, subject, ephemeral_expiration",
        "jid (7 rows): _id, raw_string",
        "jid_map (1 rows): lid_row_id, jid_row_id",
        "message (13 rows): _id, chat_row_id, from_me, key_id, sender_jid_row_id, timestamp, text_data, message_type, status",
        "message_call_log (0 rows): message_row_id, call_log_row_id",
        "message_ephemeral (0 rows): message_row_id",
        "missing for import: none",
      ].join("\n"),
    );
    expect(report).not.toContain("447700900");
    expect(report).not.toContain("Book club");
  });

  it("refuses a file that is not a database without SQLite's error text", async () => {
    await expect(openMsgstore("package.json")).rejects.toThrow(/^Not a readable SQLite database$/);
  });

  it("does not repeat the path of a file it cannot find", async () => {
    await expect(openMsgstore(".scratch/+447700900000/msgstore.db")).rejects.toThrow(/^WhatsApp database file not found$/);
  });
});
