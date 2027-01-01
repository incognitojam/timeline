import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { hiddenEventExclusionClause } from "../../db/events";
import { linkIdentityToContact, unlinkIdentity, upsertIdentity } from "../../db/identities";
import { Database } from "../../db/sqlite";
import { initDb } from "../../db/schema";
import { getReactionSummary } from "../../lib/format";
import { getConversation } from "../../db/conversations";
import { wrapDatabase } from "../../db/pool";
import { buildMsgstore, type FixtureMessage, type Msgstore } from "./msgstore-fixture";
import { importMacMessages, importMsgstore, inspectMsgstore, openMsgstore } from "./parser";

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

  describe("edited texts", () => {
    const original = { chat: ALICE, fromMe: false, keyId: "SENT", timestamp: T0, text: "Friday" };
    const edited = { ...original, keyId: "EDIT", originalKeyId: original.keyId, text: "Saturday" };
    const snapshot = (message: FixtureMessage, omit: string[] = []) =>
      buildMsgstore({ chats: [{ jid: message.chat }], messages: [message] }, { omit });
    const events = () => db.query<{ id: number; source_id: string; raw_data: string }, []>("SELECT * FROM events ORDER BY id").all();

    it.each(["message_edit_info", "message_edit_info.original_key_id", "message_edit_info.message_row_id"])(
      "keeps the current key without %s, then repairs it in place when edit information is available",
      missing => {
        using legacy = snapshot({ ...edited, reactions: [{ emoji: "👍", fromMe: true, timestamp: T0 + 1 }] }, [missing]);
        run(legacy);
        db.exec("UPDATE events SET raw_data = json_remove(raw_data, '$.origin')");
        const before = events()[0]!;
        expect(before.source_id).toBe("+447700900001:0:EDIT");
        const raw = JSON.parse(before.raw_data);
        expect(raw).toMatchObject({ key_id: "EDIT", reactions: ["👍"] });
        using current = snapshot(edited);
        expect(run(current)).toMatchObject({ imported: 0, updated: 1 });
        const after = events()[0]!;
        expect(events()).toEqual([{ ...before, source_id: "+447700900001:0:SENT", raw_data: after.raw_data }]);
        expect(JSON.parse(after.raw_data)).toEqual({ ...raw, key_id: "SENT", edit_key_id: "EDIT" });
        expect(run(current)).toMatchObject({ imported: 0, updated: 0, existing: 1 });
        expect(events()).toEqual([after]);
      },
    );

    it("keeps the first backup's text across edits and still picks up reactions", () => {
      using first = snapshot(original);
      using second = snapshot({ ...edited, reactions: [{ emoji: "👍", fromMe: true, timestamp: T0 + 1 }] });
      run(first);
      const id = events()[0]!.id;
      expect(run(second)).toMatchObject({ imported: 0, updated: 1 });
      expect(events()).toMatchObject([{ id, content: original.text, source_id: "+447700900001:0:SENT" }]);
      expect(JSON.parse(events()[0]!.raw_data)).toMatchObject({ text_data: original.text, key_id: "SENT", edit_key_id: "EDIT", reactions: ["👍"] });
    });

    it("does not overwrite or merge two occupied keys", () => {
      using first = snapshot(original);
      using legacy = snapshot(edited, ["message_edit_info"]);
      run(first);
      run(legacy);
      const before = events();
      expect(before).toHaveLength(2);
      using current = snapshot({ ...edited, reactions: [{ emoji: "👍", fromMe: true, timestamp: T0 + 1 }] });
      expect(run(current)).toMatchObject({ imported: 0, updated: 0 });
      expect(events()).toEqual(before);
    });

    it("never moves an edit key from a different time, direction or chat", () => {
      using legacy = buildMsgstore({ chats: [{ jid: ALICE }, { jid: BOB }], messages: [
        { ...edited, timestamp: T0 - 1 }, { ...edited, fromMe: true }, { ...edited, chat: BOB },
      ] }, { omit: ["message_edit_info"] });
      run(legacy);
      const before = events();
      using current = snapshot(edited);
      expect(run(current)).toMatchObject({ imported: 1, updated: 0 });
      expect(events().slice(0, 3)).toEqual(before);
      expect(events()[3]?.source_id).toBe("+447700900001:0:SENT");
    });

    it("repairs the edit key after resolving the old chat's LID", () => {
      using legacy = snapshot({ ...edited, chat: BOB_LID }, ["message_edit_info"]);
      run(legacy);
      const id = events()[0]!.id;
      using current = buildMsgstore({ chats: [{ jid: BOB }], messages: [{ ...edited, chat: BOB }], lidMap: { [BOB_LID]: BOB } });
      expect(run(current).imported).toBe(0);
      expect(events()).toMatchObject([{ id, source_id: "+447700900002:0:SENT", conversation_id: "+447700900002" }]);
    });
  });

  describe("reactions", () => {
    const text = { chat: ALICE, fromMe: true, keyId: "K", timestamp: T0, text: "original" };
    const reaction = (emoji: string, offset: number, sender?: string) =>
      ({ emoji, timestamp: T0 + offset, fromMe: !sender, sender });
    const snapshot = (message: FixtureMessage, omit: string[] = []) =>
      buildMsgstore({ chats: [{ jid: message.chat }], messages: [message] }, { omit });
    const stored = () => db.query<{ raw_data: string; reaction_count: number | null }, [string]>(
      "SELECT e.raw_data, m.reaction_count FROM events e JOIN messages m USING(id) WHERE e.source_account = ?",
    ).get(OWNER)!;

    it("counts each person's last emoji without storing group reactors or adding them to people", async () => {
      const backup = snapshot({ ...text, chat: GROUP, reactions: [
        reaction("😮", 1, ALICE), reaction("👍🏽", 2, ALICE), reaction("👍🏽", 3, BOB),
        reaction("❤️", 4), reaction("😮", 5, CAROL_LID), reaction("", 6, CAROL_LID),
      ] });
      expect(run(backup)).toMatchObject({ imported: 1, identities: 1 });
      expect(stored().reaction_count).toBe(3);
      const conversation = await getConversation(wrapDatabase(db), { source: "whatsapp", sourceAccount: OWNER, conversationId: GROUP });
      expect(conversation).toHaveLength(1);
      expect(getReactionSummary(conversation[0])).toEqual({
        description: "[reactions: 👍🏽 ×2; ❤️ ×1]", reactionEntries: 3, summarizedEntries: 3, skippedEntries: 0,
      });
      for (const jid of [ALICE, BOB, CAROL_LID]) expect(conversation[0].raw_data).not.toContain(jid);
      expect(rows()[0]?.people).toBe(JSON.stringify([`phone:${OWNER}`]));
    });

    it("distinguishes both sides of a direct chat with the same placeholder sender", () => {
      run(snapshot({ ...text, reactions: [reaction("👍", 1), { ...reaction("👍", 2), fromMe: false }] }));
      expect(stored().reaction_count).toBe(2);
    });

    it("uses this account's mappings to count a group reactor once across LID and number changes", () => {
      const group = { ...text, chat: GROUP };
      run(buildMsgstore({ chats: [], messages: [], lidMap: { [BOB_LID]: BOB } }));
      const joined = snapshot({ ...group, reactions: [reaction("😮", 1, BOB), reaction("👍", 2, BOB_LID)] });
      run(joined);
      expect(JSON.parse(stored().raw_data).reactions).toEqual(["👍"]);
      expect(stored().raw_data).not.toContain(BOB_LID);
      expect(stored().raw_data).not.toContain(BOB);
      const removed = snapshot({ ...group, reactions: [reaction("👍", 2, BOB_LID), reaction("", 3, BOB)] });
      expect(run(removed).updated).toBe(1);
      expect(run(joined).updated).toBe(0);
      expect(stored().reaction_count).toBe(0);
      importMsgstore(db, joined, { sourceAccount: "+447700900003", importBatch: "other" });
      expect(db.query("SELECT reaction_count FROM messages WHERE source_account <> ?").get(OWNER)).toEqual({ reaction_count: 2 });
    });

    it("ignores missing, invalid and disputed group senders without losing the owner's reaction", () => {
      run(buildMsgstore({ chats: [], messages: [], lidMap: { [BOB_LID]: BOB } }));
      const backup = buildMsgstore({
        chats: [{ jid: GROUP }], lidMap: { [BOB_LID]: ALICE },
        messages: [{ ...text, chat: GROUP, reactions: [
          reaction("❤️", 1), reaction("😮", 2, ALICE), reaction("😮", 3, ALICE),
          reaction("😮", 4, ALICE), reaction("😮", 5, ALICE), reaction("😮", 6, GROUP), reaction("😮", 7, BOB_LID),
        ] }],
      });
      backup.exec(`
        UPDATE message_add_on SET sender_jid_row_id = NULL WHERE _id = 2;
        UPDATE message_add_on SET sender_jid_row_id = -1 WHERE _id = 3;
        UPDATE message_add_on SET sender_jid_row_id = 0 WHERE _id = 4;
        UPDATE message_add_on SET sender_jid_row_id = 999 WHERE _id = 5;
      `);
      run(backup);
      expect(JSON.parse(stored().raw_data)).toMatchObject({ reactions: ["❤️"], reactions_timestamp: T0 + 1 });
    });

    it("enriches only the same account and message, leaving edits and older replays alone", () => {
      const first = snapshot(text, ["message_add_on", "message_add_on_reaction"]);
      run(first);
      importMsgstore(db, first, { sourceAccount: "+447700900003", importBatch: "other" });
      const original = JSON.parse(stored().raw_data);
      const later = snapshot({ ...text, text: "edited", reactions: [reaction("❤️", 2)] });
      expect(run(later)).toMatchObject({ imported: 0, updated: 1 });
      expect(run(later)).toMatchObject({ existing: 1, updated: 0 });
      expect(run(first).updated).toBe(0);
      expect(run(snapshot({ ...text, timestamp: T0 + 1, reactions: [reaction("😮", 3)] })).updated).toBe(0);
      expect(run(snapshot({ ...text, disappearing: true, reactions: [reaction("😮", 4)] })).updated).toBe(0);
      expect(JSON.parse(stored().raw_data)).toEqual({ ...original, reactions: ["❤️"], reactions_timestamp: T0 + 2 });
      expect(db.query("SELECT reaction_count FROM messages WHERE source_account <> ?").get(OWNER)).toEqual({ reaction_count: null });
      expect(rows().map((r) => r.content)).toEqual(["original", "original"]);
      expect(run(snapshot({ ...text, reactions: [reaction("", 5)] })).updated).toBe(1);
      expect(run(later).updated).toBe(0);
      expect(stored().reaction_count).toBe(0);
    });

    it("skips unknown schemas, unrelated add-ons, expiring reactions and malformed data", () => {
      const message = { ...text, chat: GROUP, reactions: [1, 2, 3, 4, 5, 6].map((i) => reaction("😮", i, `10000000000000${i}@lid`)) };
      expect(run(snapshot(message, ["message_add_on_reaction.reaction"]))).toMatchObject({
        imported: 1, unsupportedReactionSchema: true,
      });
      expect(run(snapshot(message, ["message_add_on.expiry_timestamp"])).unsupportedReactionSchema).toBe(true);
      const backup = snapshot(message);
      backup.exec(`
        UPDATE message_add_on SET chat_row_id = 2 WHERE _id = 1;
        UPDATE message_add_on SET message_add_on_type = 67 WHERE _id = 2;
        UPDATE message_add_on SET expiry_duration_in_secs = 60 WHERE _id = 3;
        UPDATE message_add_on SET expiry_timestamp = 'unknown' WHERE _id = 4;
        UPDATE message_add_on SET expiry_type = 1 WHERE _id = 5;
        UPDATE message_add_on_reaction SET reaction = 'unrelated text' WHERE message_add_on_row_id = 6;
      `);
      expect(run(backup)).toMatchObject({ updated: 0, existing: 1 });
      expect(stored().reaction_count).toBeNull();
    });

    it("keeps reactions across sender resolution and ignores another sender with the same group key", () => {
      const group = { ...text, chat: GROUP, fromMe: false };
      run(snapshot({ ...group, sender: BOB_LID }));
      expect(run(snapshot({ ...group, sender: BOB_LID, reactions: [reaction("👍", 3)] })).updated).toBe(1);
      const older = snapshot({ ...group, sender: BOB, text: "earlier edit", reactions: [reaction("😮", 1), reaction("😮", 2, ALICE)] });
      expect(run(older).updated).toBe(1);
      expect(run(older).updated).toBe(0);
      expect(run(snapshot({ ...group, sender: ALICE, reactions: [reaction("😮", 4)] })).updated).toBe(0);
      expect(JSON.parse(stored().raw_data)).toMatchObject({
        text_data: "original", reactions: ["👍"], reactions_timestamp: T0 + 3, sender_jid: BOB,
      });
    });

    it("keeps the newer reactions when a mapped LID merges with an existing number", () => {
      run(snapshot({ ...text, chat: BOB_LID, reactions: [reaction("❤️", 2)] }));
      run(snapshot({ ...text, chat: BOB, reactions: [reaction("😮", 1)] }));
      run(buildMsgstore({ chats: [], messages: [], lidMap: { [BOB_LID]: BOB } }));
      expect(rows()).toHaveLength(1);
      expect(JSON.parse(stored().raw_data).reactions).toEqual(["❤️"]);
    });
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

    const number = "+447700900004";
    const linkLid = () => {
      const contact = Number(db.run("INSERT INTO contacts (display_name, hidden) VALUES ('Dave', 1)").lastInsertRowid);
      linkIdentityToContact(db, "whatsapp", "lid:100000000000004", contact);
      return contact;
    };
    const phoneIdentity = () => db.query("SELECT display_name, contact_id FROM identities WHERE platform = 'phone' AND platform_id = ?").get(number);

    it("keeps a hidden contact's group and direct messages hidden when their number is learned, until unlinked", () => {
      run(buildMsgstore({
        chats: [{ jid: DAVE_LID }, { jid: GROUP }],
        messages: [...dm(DAVE_LID, "K1", "K2"), { chat: GROUP, fromMe: false, sender: DAVE_LID, keyId: "G1", timestamp: T0, text: "hello" }],
      }));
      const contact = linkLid();
      upsertIdentity(db, { platform: "phone", platformId: number, displayName: "D" });
      const visible = () => db.query(`SELECT e.id FROM events e WHERE ${hiddenEventExclusionClause("e", false, "per-event")}`).all();
      expect(visible()).toEqual([]);
      const mapped = () => snapshot(DAVE, ["K1", "K2", "K3"], { [DAVE_LID]: DAVE });
      run(mapped());
      expect(phoneIdentity()).toEqual({ display_name: "D", contact_id: contact });
      expect(rows()).toHaveLength(4);
      for (const row of rows()) expect(JSON.parse(row.people)).toContain("phone:" + number);
      expect(visible()).toEqual([]);
      unlinkIdentity(db, "phone", number);
      run(mapped());
      expect(phoneIdentity()).toHaveProperty("contact_id", null);
      expect(visible()).toHaveLength(4);
    });

    it("keeps both contact links when the number is already linked", () => {
      run(snapshot(DAVE_LID, ["K1"]));
      const contact = linkLid();
      run(snapshot(DAVE, ["K1"]));
      const other = Number(db.run("INSERT INTO contacts (display_name) VALUES ('Alex')").lastInsertRowid);
      linkIdentityToContact(db, "phone", number, other);
      run(snapshot(DAVE, ["K1"], { [DAVE_LID]: DAVE }));
      expect(rows()).toHaveLength(1);
      expect(phoneIdentity()).toHaveProperty("contact_id", other);
      expect(db.query("SELECT contact_id FROM identities WHERE platform = 'whatsapp'").get()).toEqual({ contact_id: contact });
    });

    it.each(["backup", "Mac"])("keeps the contact when a group sender from a %s message gains a number without a mapping", (origin) => {
      const group = (sender: string) => buildMsgstore({ chats: [{ jid: GROUP }],
        messages: [{ chat: GROUP, fromMe: false, sender, keyId: "G1", timestamp: T0, text: "hello" }] });
      if (origin === "backup") run(group(DAVE_LID));
      else {
        run(buildMsgstore({ chats: [{ jid: GROUP }], messages: [] }));
        importMacMessages(db, [{ _id: 1, fresh: 1, recent: 1, deleted: 0, chat_jid: GROUP, key_id: "G1", text_data: "hello", timestamp: T0,
          chat_subject: null, session_type: 1, from_me: 0, message_type: 0, status: null, sender_jid: DAVE_LID }],
          { sourceAccount: OWNER, importBatch: "mac" });
      }
      const contact = linkLid();
      run(group(DAVE));
      expect(phoneIdentity()).toHaveProperty("contact_id", contact);
      unlinkIdentity(db, "phone", number);
      run(group(DAVE));
      expect(phoneIdentity()).toHaveProperty("contact_id", null);
    });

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
        "message_add_on (0 rows): _id, chat_row_id, from_me, sender_jid_row_id, parent_message_row_id, timestamp, message_add_on_type, expiry_duration_in_secs, expiry_timestamp, expiry_type",
        "message_add_on_reaction (0 rows): message_add_on_row_id, reaction",
        "message_call_log (0 rows): message_row_id, call_log_row_id",
        "message_edit_info (0 rows): message_row_id, original_key_id",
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
