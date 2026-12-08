import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createContact } from "./contacts";
import { linkIdentityToContact, upsertIdentity } from "./identities";
import { getPersonConversation, parsePersonKey } from "./person-conversation";
import { wrapDatabase } from "./pool";
import { initDb } from "./schema";
import { Database } from "./sqlite";

const BOB = "+15550100001";
const CAROL = "+15550100002";
const ACCOUNT = "+15550100000";

let db: Database;
let bob: number;

function insert(source: string, type: string, timestamp: string, conversationId: string, content: string, rawData: object = {}): number {
  return Number(db.prepare(`
    INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, raw_data, conversation_id)
    VALUES (?, ?, ?, ?, ?, 'Bob', ?, ?, ?)
  `).run(source, `${source}-${content}`, ACCOUNT, type, timestamp, content, JSON.stringify(rawData), conversationId).lastInsertRowid);
}

const ME = { participant_id: "1", number: ACCOUNT, is_me: true, visible: true };
const BOB_PARTICIPANT = { participant_id: "2", number: BOB, is_me: false, visible: true };

beforeEach(() => {
  db = new Database(":memory:");
  initDb(db);
  bob = createContact(db, "Bob");
  upsertIdentity(db, { platform: "phone", platformId: BOB, displayName: "Bob" });
  linkIdentityToContact(db, "phone", BOB, bob);
});

afterEach(() => db.close());

describe("getPersonConversation", () => {
  test("merges Google Messages texts and phone calls in order across pages", async () => {
    const expected = [
      // Bob listed twice, the older form hidden, is still a one-to-one chat.
      insert("google-messages", "sms:received", "2026-01-01T10:00:00.000Z", BOB, "hi", {
        participants: [ME, BOB_PARTICIPANT, { participant_id: "4", number: "015550100001", is_me: false, visible: false }],
      }),
      insert("phone", "call:outgoing", "2026-01-01T10:05:00.000Z", BOB, "call-1"),
      // Same instant: the event id breaks the tie, on both sides of a page boundary.
      insert("google-messages", "rcs:sent", "2026-01-01T10:10:00.000Z", BOB, "on my way"),
      insert("phone", "call:incoming", "2026-01-01T10:10:00.000Z", BOB, "call-2"),
      insert("google-messages", "rcs:received", "2026-01-01T10:20:00.000Z", BOB, "see you"),
    ];
    // Left out: phone backup texts, a group chat with Bob, WhatsApp, and someone else.
    insert("phone", "sms:received", "2026-01-01T10:00:00.000Z", BOB, "hi-backup");
    insert("google-messages", "rcs:received", "2026-01-01T10:15:00.000Z", `${BOB}~${CAROL}`, "group");
    insert("whatsapp", "message:dm", "2026-01-01T10:16:00.000Z", BOB, "whatsapp");
    insert("google-messages", "rcs:received", "2026-01-01T10:17:00.000Z", CAROL, "carol");
    // A group whose third member has no number keys on Bob's number alone.
    insert("google-messages", "rcs:received", "2026-01-01T10:18:00.000Z", BOB, "unnumbered-group", {
      participants: [ME, BOB_PARTICIPANT, { participant_id: "3", is_me: false, visible: true }],
    });

    const read = async (order: "asc" | "desc") => {
      const ids: number[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await getPersonConversation(wrapDatabase(db), { contactId: bob, limit: 2, cursor, order });
        if (!page) throw new Error("no page");
        expect(page.title).toBe("Bob");
        ids.push(...page.events.map((event) => event.id));
        if (!page.nextCursor) return ids;
        cursor = page.nextCursor;
      }
    };

    expect(await read("asc")).toEqual(expected);
    expect(await read("desc")).toEqual([...expected].reverse());
  });

  test("a contact without a phone number has an empty stream, and an unknown one has none", async () => {
    const dave = createContact(db, "Dave");
    expect(await getPersonConversation(wrapDatabase(db), { contactId: dave, limit: 10, order: "desc" }))
      .toEqual({ title: "Dave", events: [], nextCursor: null });
    expect(await getPersonConversation(wrapDatabase(db), { contactId: 999, limit: 10, order: "desc" })).toBeNull();
  });
});

test("parsePersonKey accepts only contact keys", () => {
  expect(parsePersonKey("contact:42")).toBe(42);
  expect(parsePersonKey(`phone:${BOB}`)).toBeNull();
  expect(parsePersonKey("contact:")).toBeNull();
});
