import { expect, test } from "bun:test";
import { wrapDatabase } from "../../db/pool";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { discordSearchContext } from "./search-context";

function setup(db: Database) {
  initDb(db);
  const insert = db.prepare(`INSERT INTO events
    (source, source_id, source_account, conversation_id, timestamp, type, content, raw_data, source_deleted_observed_at)
    VALUES ('discord', ?, ?, ?, ?, ?, ?, ?, ?)`);
  return (n: number, options: {
    account?: string | null; room?: string; reply?: number; type?: string; minute?: number; deleted?: boolean;
    raw?: object; content?: string;
  } = {}) => {
    const time = new Date(Date.UTC(2026, 0, 1, 0, options.minute ?? n)).toISOString();
    return Number(insert.run(String(n), options.account === undefined ? "example" : options.account,
      options.room ?? "room", time, options.type ?? "message:guild", options.content ?? `Message ${n}`,
      JSON.stringify(options.raw ?? { author: { username: "Alice" }, message_reference: options.reply ? { message_id: String(options.reply) } : undefined,
        referenced_message: { content: "Private snapshot" } }), options.deleted ? time : null).lastInsertRowid);
  };
}

test("links a distant parent and delayed replies without repeating nearby messages", async () => {
  using db = new Database(":memory:");
  const add = setup(db);
  const parent = add(1);
  const before = add(49);
  const id = add(50, { reply: 1 });
  const immediate = add(51, { reply: 50 });
  const next = add(52);
  const last = add(53);
  add(54);
  const delayed = add(95, { reply: 50 });
  add(96, { reply: 50, type: "message:guild:forward" });
  add(97, { reply: 50, deleted: true });
  add(98, { reply: 50, room: "other" });
  add(99, { reply: 50, account: "other" });
  db.exec("PRAGMA query_only = ON");
  const read = wrapDatabase(db);
  const messages = await discordSearchContext(read, id);
  expect(messages.map(m => [m.id, m.relation])).toEqual([
    [parent, "parent"], [before, "nearby"], [immediate, "reply"], [next, "nearby"], [last, "nearby"], [delayed, "reply"],
  ]);
  expect(messages[0]).toEqual({ id: parent, timestamp: "2026-01-01T00:01:00.000Z",
    relation: "parent", content: "Message 1", author: "Alice" });
  expect(JSON.stringify(messages)).not.toContain("Private snapshot");
});

test("keeps null accounts separate, orders ties, and bounds the reverse lookup", async () => {
  using db = new Database(":memory:");
  const add = setup(db);
  add(1, { room: "other", account: null });
  add(1);
  const id = add(2, { reply: 1, account: null });
  for (let i = 1; i <= 101; i++) add(2 + i, { account: null, minute: 2, reply: i >= 100 ? 2 : undefined });
  const messages = await discordSearchContext(wrapDatabase(db), id);
  expect(messages.map(m => m.content)).toEqual(["Message 3", "Message 4", "Message 5", "Message 102"]);
});

test("never expands a deleted match or uses an embedded preview for a missing original", async () => {
  using db = new Database(":memory:");
  const add = setup(db);
  const deleted = add(1, { deleted: true });
  const id = add(2, { reply: 1 });
  add(90);
  for (const anchor of [id, deleted, 999]) expect(await discordSearchContext(wrapDatabase(db), anchor)).toEqual([]);
});

test("shows at most three direct replies even when unrelated posts interrupt", async () => {
  using db = new Database(":memory:");
  const add = setup(db);
  const id = add(1);
  for (let i = 2; i <= 10; i++) add(i, { reply: i % 2 === 0 ? 1 : undefined });
  const messages = await discordSearchContext(wrapDatabase(db), id);
  expect(messages.filter(m => m.relation === "reply").map(m => m.content))
    .toEqual(["Message 2", "Message 4", "Message 6"]);
});

test("distinguishes archived replies from pin notices and other system references", async () => {
  using db = new Database(":memory:");
  const add = setup(db);
  const id = add(1);
  add(40, { raw: { type: 6, message_reference: { type: 0, message_id: "1" } } });
  add(41, { raw: { type: "ChannelPinnedMessage", rawType: 6, reference: { messageId: "1" } } });
  const reply = add(42, { raw: {
    type: "Reply", rawType: 19, reference: { type: 0, messageId: "1" }, author: { name: "Bob" },
  } });
  const read = wrapDatabase(db);
  expect(await discordSearchContext(read, id)).toMatchObject([{ id: reply, relation: "reply", author: "Bob" }]);
  expect((await discordSearchContext(read, reply)).filter(m => m.relation === "parent")).toMatchObject([{ id }]);
});

test("finds nearby text on both sides of calls and renders mentions in the viewer's time zone", async () => {
  using db = new Database(":memory:");
  const add = setup(db);
  add(1, { content: "Meet <@111> <t:1686682800:t>", raw: { mentions: [{ id: "111", username: "Alice" }] } });
  for (const n of [2, 3, 4, 6, 7, 8]) add(n, { type: "message:dm:call" });
  const id = add(5);
  add(9);
  const messages = await discordSearchContext(wrapDatabase(db), id, "Europe/London");
  expect(messages.map(m => m.content)).toEqual(["Meet @Alice 20:00", "Message 9"]);
});
