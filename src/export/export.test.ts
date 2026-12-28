import { Database } from "../db/sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { wrapDatabase } from "../db/pool";
import { initDb, type TimelineEvent } from "../db/schema";
import { exportContact, exportConversation, filterLargeGroups } from "./export";

function makeEvent(id: number, sender: string, timestamp: string): TimelineEvent {
  return {
    id,
    source: "discord",
    source_id: `event-${id}`,
    source_account: null,
    type: "event",
    timestamp,
    end_timestamp: null,
    duration_ms: null,
    title: "Project chat",
    content: `Message ${id}`,
    latitude: null,
    longitude: null,
    location_name: null,
    people: JSON.stringify([sender, "Alice", "discord:bob", "Carol", "Dana", "Erin"]),
    tags: null,
    raw_data: "{}",
    imported_at: "2026-01-01T00:00:00Z",
    import_batch: null,
    conversation_id: null,
    source_deleted_observed_at: null,
  };
}

const filterOptions = { groupSize: 5, contextHours: 1, contextMessages: 1 };

describe("filterLargeGroups", () => {
  test("keeps every event from a small group", () => {
    const events = [
      { ...makeEvent(1, "Alice", "2026-01-01T10:00:00Z"), people: JSON.stringify(["Alice", "Bob"]) },
      { ...makeEvent(2, "Bob", "2026-01-01T10:01:00Z"), people: JSON.stringify(["Bob", "Alice"]) },
    ];

    expect(filterLargeGroups(events, new Set(), filterOptions)).toEqual(events);
  });

  test("keeps anchor messages with asymmetric message and time context in large groups", () => {
    const events = [
      makeEvent(1, "Alice", "2026-01-01T10:00:00Z"),
      makeEvent(2, "Carol", "2026-01-01T10:01:00Z"),
      makeEvent(3, "discord:bob", "2026-01-01T10:02:00Z"),
      makeEvent(4, "Dana", "2026-01-01T10:03:00Z"),
      makeEvent(5, "Alice", "2026-01-01T10:30:00Z"),
      makeEvent(6, "Carol", "2026-01-01T12:30:00Z"),
    ];

    expect(filterLargeGroups(events, new Set(["discord:bob"]), filterOptions).map((event) => event.id)).toEqual([
      2,
      3,
      4,
      5,
    ]);
  });
});

describe("exportContact", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    initDb(db);
    const contactId = Number(db.prepare("INSERT INTO contacts (display_name) VALUES ('Bob')").run().lastInsertRowid);
    db.prepare("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('discord', 'bob', ?)").run(contactId);

    for (const event of [
      makeEvent(1, "Alice", "2026-01-01T10:00:00Z"),
      makeEvent(2, "Carol", "2026-01-01T10:01:00Z"),
      makeEvent(3, "discord:bob", "2026-01-01T10:02:00Z"),
      makeEvent(4, "Dana", "2026-01-01T10:03:00Z"),
      makeEvent(5, "Alice", "2026-01-01T10:30:00Z"),
      makeEvent(6, "Carol", "2026-01-01T12:30:00Z"),
    ]) {
      db.prepare(`
        INSERT INTO events (
          id, source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.id,
        event.source,
        event.source_id,
        event.source_account,
        event.type,
        event.timestamp,
        event.title,
        event.content,
        event.people,
        event.raw_data,
        event.conversation_id,
      );
    }
  });

  afterEach(() => db.close());

  test("bypasses large-group filtering when all is set", async () => {
    const result = await exportContact(wrapDatabase(db), { names: ["Bob"] }, {
      all: true,
      ...filterOptions,
      compactAuthors: true,
      noSummaries: false,
      fullTimestamps: false,
    });

    expect(result.kind).toBe("export");
    if (result.kind !== "export") throw new Error("Expected a resolved contact export");
    expect(result.events.map((event) => event.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("reads group context from the conversation when only senders are indexed", async () => {
    db.exec("DELETE FROM events");
    const members = ["discord:alice", "discord:bob", "discord:carol", "discord:dana", "discord:erin"];
    const senders = ["discord:alice", "discord:carol", "discord:bob", "discord:dana", "discord:alice", "discord:carol"];
    const times = ["10:00", "10:01", "10:02", "10:03", "10:30", "12:30"];
    senders.forEach((sender, index) => {
      db.prepare(`
        INSERT INTO events (id, source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
        VALUES (?, 'discord', ?, 'alex', 'message:group', ?, 'Project chat', 'Message', ?, '{}', 'discord:project')
      `).run(index + 1, `group-${index + 1}`, `2026-01-01T${times[index]}:00Z`,
        JSON.stringify([sender, ...members.filter((member) => member !== sender)]));
    });
    // Index only each message's sender, as group messages are indexed from now on.
    db.exec("DELETE FROM event_people WHERE is_sender = 0");

    const result = await exportContact(wrapDatabase(db), { names: ["Bob"] }, {
      all: false,
      ...filterOptions,
      compactAuthors: true,
      noSummaries: false,
      fullTimestamps: false,
    });

    if (result.kind !== "export") throw new Error("Expected a resolved contact export");
    expect(result.totalBeforeFilter).toBe(6);
    expect(result.events.map((event) => event.id)).toEqual([2, 3, 4, 5]);
  });
});

describe("exportConversation", () => {
  let db: Database;
  const render = { compactAuthors: true, noSummaries: false, fullTimestamps: false };

  /** Adds a message at this minute, or with no time, and returns its id. */
  const message = (source: string, account: string | null, minute: number | null, { title = "Bob" as string | null, conversation = "+15550100" } = {}) =>
    Number(db.prepare(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
      VALUES (?, ?, ?, 'message:dm', ?, ?, 'hi', '[]', '{}', ?)
    `).run(source, crypto.randomUUID(), account, minute === null ? null : `2026-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`, title, conversation).lastInsertRowid);
  const exported = async (conversationId: string, options: Partial<Parameters<typeof exportConversation>[2]> = {}) => {
    const { events, totalEventCount } = await exportConversation(wrapDatabase(db), { conversationId }, { ...render, includeTotal: true, ...options });
    return { ids: events.map((event) => event.id), total: totalEventCount };
  };

  beforeEach(() => {
    db = new Database(":memory:");
    initDb(db);
  });
  afterEach(() => db.close());

  test("a conversation id held by several sources and accounts exports as one, in time order", async () => {
    const ids = [
      message("whatsapp", "alice", 1),
      message("phone", "alice", 2),
      message("google-messages", "alice", 3),
      message("phone", "alice-work", 3),
      message("phone", "alice", 4),
      message("whatsapp", "alice", 5),
    ];
    message("phone", "alice", 3, { conversation: "+15550199" });
    expect(await exported("+15550100")).toEqual({ ids, total: 6 });
    expect(await exported("+15550100", { limit: 3, mostRecent: true })).toEqual({ ids: ids.slice(3), total: 6 });
    // One source still takes in each of its accounts, around an event as well.
    const phone = [ids[1], ids[3], ids[4]];
    expect(await exported("+15550100", { source: "phone" })).toEqual({ ids: phone, total: 3 });
    expect(await exported("+15550100", { source: "phone", aroundEventId: ids[3], limit: 2 })).toEqual({ ids: phone.slice(1), total: 3 });
  });

  test("untitled, undated and accountless messages are exported, whatever the conversation summaries hold", async () => {
    const undated = message("phone", "alice", null);
    const untitled = message("phone", "untitled-only", 1, { title: null });
    const accountless = message("phone", null, 2, { title: null });
    const titled = message("phone", "alice", 3);
    expect(db.query("SELECT source_account FROM conversation_summaries").all()).toEqual([{ source_account: "alice" }]);
    const ids = [undated, untitled, accountless, titled];
    expect(await exported("+15550100")).toEqual({ ids, total: 4 });
    db.exec("DELETE FROM conversation_summaries");
    expect(await exported("+15550100")).toEqual({ ids, total: 4 });
    for (const [at, id] of ids.entries()) {
      const near = await exported("+15550100", { aroundEventId: id, limit: 3 });
      expect(near.ids).toEqual(at < 2 ? ids.slice(0, 3) : ids.slice(1));
    }
  });

  test("an id no message has exports nothing, and an event that is not one of its messages is refused", async () => {
    const other = message("phone", "alice", 1, { conversation: "+15550199" });
    expect(await exported("+15550100")).toEqual({ ids: [], total: 0 });
    expect(await exported("+15550199", { source: "discord" })).toEqual({ ids: [], total: 0 });
    message("phone", "alice", 1);
    await expect(exported("+15550100", { aroundEventId: other })).rejects.toThrow(`Event ${other} is not a message in conversation +15550100`);
    // No importer files anything but messages under a conversation; if one did, it says so rather than leaving it out quietly.
    const post = message("phone", "alice", 2);
    const shouted = message("phone", "alice", 3);
    db.query("UPDATE events SET type = 'MESSAGE:dm' WHERE id = ?").run(shouted);
    expect((await exported("+15550100", { aroundEventId: shouted, limit: 1 })).ids).toEqual([shouted]);
    db.query("UPDATE events SET type = 'post' WHERE id = ?").run(post);
    await expect(exported("+15550100", { aroundEventId: post, limit: 3 })).rejects.toThrow(`Event ${post} is not a message in conversation +15550100`);
  });
});
