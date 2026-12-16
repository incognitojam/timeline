import { getDb } from "../db/schema";
import { expect, test } from "bun:test";
import { getAppStateDb, initAppStateDb } from "../db/app-state";
import { Database } from "../db/sqlite";
import { app } from "./index";

const path = "/api/transcription/vocabulary";
function change(body: unknown) {
  return app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

test("private vocabulary lists survive reopening and reject stale edits and deletions", async () => {
  const fields = { title: `Garden club ${crypto.randomUUID()}`, terms: ["Yarrow", "Calendula"] };
  for (const terms of [[], ["A", "A"], ["<bad>"], ["a".repeat(51)], Array.from({ length: 101 }, (_, i) => "A" + i)]) {
    expect((await change({ action: "create", ...fields, terms })).status).toBe(400);
  }
  const response = await change({ action: "create", ...fields });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const { lists } = await response.json();
  const list = lists.find((row: { title: string }) => row.title === fields.title);
  try {
    expect(list).toMatchObject(fields);
    const edited = { id: list.id, revision: list.revision, title: "Garden show", terms: ["Cosmos"] };
    expect((await change({ action: "update", ...edited })).status).toBe(200);
    expect((await change({ action: "update", ...edited })).status).toBe(409);
    const remove = { action: "delete", id: list.id, revision: list.revision };
    expect((await change(remove)).status).toBe(409);
    const result = await app.request(path);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect((await result.json()).lists).toContainEqual({ ...list, ...edited, revision: 2 });
    expect((await (await change({ ...remove, revision: 2 })).json()).lists).not.toContainEqual(expect.objectContaining({ id: list.id }));
  } finally {
    getAppStateDb().run("DELETE FROM scribe_vocabulary WHERE id = ?", [list.id]);
  }
});

test("existing lists keep their terms and start with no associated person", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE scribe_vocabulary (id INTEGER PRIMARY KEY AUTOINCREMENT, revision INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, terms TEXT NOT NULL)`);
    db.run("INSERT INTO scribe_vocabulary (title, terms) VALUES (?, ?)", ["Baking", '["Rye"]']);
    initAppStateDb(db);
    initAppStateDb(db);
    expect(db.query("SELECT * FROM scribe_vocabulary").all()).toEqual([
      { id: 1, revision: 1, title: "Baking", terms: '["Rye"]', contact_id: null },
    ]);
  } finally {
    db.close();
  }
});

test("the library can suggest a list for a visible contact before a recording exists", async () => {
  const db = getDb();
  const contactId = Number(db.run("INSERT INTO contacts (display_name, hidden) VALUES ('Robin', 1)").lastInsertRowid);
  const input = { action: "create", title: "Workshop", terms: ["Cosmos"], contactId };
  try {
    expect((await change(input)).status).toBe(409);
    db.run("UPDATE contacts SET hidden = 0 WHERE id = ?", [contactId]);
    const created = await change(input);
    expect(created.status).toBe(200);
    expect((await created.json()).lists).toContainEqual(expect.objectContaining({ contactId, contact: { id: contactId, name: "Robin" }, suggested: false }));
  } finally {
    getAppStateDb().run("DELETE FROM scribe_vocabulary WHERE contact_id = ?", [contactId]);
    db.run("DELETE FROM contacts WHERE id = ?", [contactId]);
    db.close();
  }
});
