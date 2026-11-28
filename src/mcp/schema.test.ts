import { normalizeReactions } from "../shared/reactions";
import { describe, expect, test } from "bun:test";
import { Database } from "../db/sqlite";
import { initDb } from "../db/schema";
import { SCHEMA_RECIPES } from "./schema";

describe("get_schema recipes", () => {
  test("every recipe runs and finds its event", () => {
    const db = new Database(":memory:");
    initDb(db);
    db.prepare("INSERT INTO contacts (id, display_name) VALUES (2, 'Alice')").run();
    db.prepare("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('discord', '111', 2)").run();
    const insert = db.prepare(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, tags, raw_data, conversation_id)
      VALUES (?, ?, 'me', ?, '2026-10-05T12:00:00.000Z', ?, ?, ?, ?, '{}', ?)
    `);
    insert.run("discord", "m1", "message:dm", "Alice", "up for mount si?", '["discord:111"]', null, "dm-1");
    insert.run("spotify", "s1", "listen:track", "Dreams", "Dreams by Fleetwood Mac", '["spotify:me"]', '["artist:Fleetwood Mac"]', null);

    insert.run("discord", "guild", "message:guild", "Example server", "hello", '["discord:111"]', null, "channel");
    db.exec(`UPDATE events SET timestamp=date('now'), raw_data='{"_channel":{"guild_id":"720000000000000001"}}' WHERE source_id='guild'`);
    insert.run("phone", "failed", "sms:failed", "Bob", "", '["phone:bob","phone:self"]', null, "phone");
    insert.run("phone", "sent", "sms:sent", "Bob", "", '["phone:self","phone:bob"]', null, "phone");
    insert.run("linkedin", "missing", "message", "Subject", "", '["linkedin:recipient"]', null, "thread");
    insert.run("chatgpt", "assistant", "chatgpt:message:assistant", "Session", "", '["chatgpt:owner"]', null, "session");
    expect(db.query("SELECT source_id,sender_name,is_self FROM messages WHERE source!='discord' ORDER BY source_id").all()).toEqual([
      { source_id: "failed", sender_name: null, is_self: null }, { source_id: "missing", sender_name: null, is_self: null }, { source_id: "sent", sender_name: "phone:self", is_self: null },
    ]);

    db.exec(`UPDATE events SET raw_data='{"reactions":[{"emoji":{"name":"ok"},"count":2,"users":[{"id":"111","name":"Alice"}]}]}' WHERE id=1`);
    for (const recipe of SCHEMA_RECIPES) {
      expect(db.query(recipe.sql).all().length, recipe.label).toBeGreaterThan(0);
    }
    const raw = db.prepare("UPDATE events SET type=?,raw_data=? WHERE id=1");
    for (const [type, reference, expected] of [
      ["message:dm", { message_id: "123" }, "123"],
      ["message:dm:forward", { message_id: "123" }, null],
      ["message:dm", { type: 1, message_id: "123" }, null],
      ["message:dm", { message_id: "" }, null],
      ["message:dm", { message_id: "12a" }, null],
      ["message:dm", { message_id: 123 }, null],
      ["message:dm", undefined, null],
    ] as const) {
      raw.run(type, JSON.stringify({ type: 19, message_reference: reference, referenced_message: { id: "123" } }));
      expect(db.query("SELECT reply_to_source_id FROM messages WHERE id=1").get()).toEqual({ reply_to_source_id: expected });
    }
    for (const source of ["discord","facebook","google-messages"]) {
      const raw_data = JSON.stringify({ reactions: [null, false, "ok", {}, { emoji: { name: "ok" }, count: "2" },
        { emoji: { name: "ok" }, count: 3, participant_ids: ["a","b"] }] });
      db.prepare("UPDATE events SET source=?,raw_data=? WHERE id=1").run(source, raw_data);
      const expected = normalizeReactions({source, raw_data})?.reduce((total,r) => total+r.count,0);
      expect(db.query("SELECT reaction_count FROM messages WHERE id=1").get()).toEqual({ reaction_count: expected });
    }
    db.exec("UPDATE events SET source='discord' WHERE id=1");
    raw.run("message:dm", '{"type":6,"message_reference":{"message_id":"123"}}');
    expect(db.query("SELECT reply_to_source_id FROM messages WHERE id=1").get()).toEqual({ reply_to_source_id: null });
    db.exec("UPDATE events SET source='instagram' WHERE id=1");
    for (const [payload, count] of [['{"reactions":[]}', 0], ['{"reactions":[{},false]}', 1]] as const) {
      raw.run("message:dm", payload);
      expect(db.query("SELECT reaction_count FROM messages WHERE id=1").get()).toEqual({ reaction_count: count });
    }
    db.close();
  });
});
