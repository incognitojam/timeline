import { expect, test } from "bun:test";
import { getDb } from "../db/schema";
import { app } from "./index";

function edit(id: number, previous: number[], contacts: number[], newName?: string) {
  return app.request(`/api/recordings/${id}/contacts`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ previous, contacts, newName }),
  });
}

async function events(path: string) {
  const response = await app.request(path);
  expect(response.status).toBe(200);
  return (await response.json()).events.map((event: { id: number }) => event.id);
}

test("manual caller is local to one recording, reversible, and respects hidden contacts", async () => {
  const db = getDb();
  const insert = db.prepare(`INSERT INTO events (source,source_id,source_account,type,timestamp,title,people,raw_data)
    VALUES (?,?,'','recording:unknown','2026-02-01T12:00:00.000Z','Example recording','["phone:example","contact:456","contact:original"]','{}')`);
  const id = Number(insert.run("call-recordings", crypto.randomUUID()).lastInsertRowid);
  const other = Number(insert.run("phone", crypto.randomUUID()).lastInsertRowid);
  const row = () => db.prepare("SELECT title, people, raw_data FROM events WHERE id=?").get(id);
  const original = row();
  expect((await edit(other, [], [], "Unrelated")).status).toBe(404);
  expect((await edit(id, [], [], "   ")).status).toBe(400);
  const created = await edit(id, [], [], "Robin Example");
  expect(created.status).toBe(200);
  const [contact] = (await created.json()).contacts;
  const path = `/api/contacts/${contact}`;
  expect(await events(path + "/events")).toEqual([id]);
  expect((await edit(id, [], [])).status).toBe(409);
  expect((await edit(id, [contact], [contact, contact])).status).toBe(400);
  expect((await edit(id, [contact], [])).status).toBe(200);
  expect(row()).toEqual(original);
  expect(await events(path + "/events")).toEqual([]);
  expect((await edit(id, [], [contact])).status).toBe(200);
  const search = "/api/search?source=call-recordings&q=Example";
  expect(await events(search)).toContain(id);
  await app.request(path, { method: "PATCH", body: JSON.stringify({ hidden: true }) });
  expect(await events(search)).not.toContain(id);
  expect(await events(path + "/events")).toEqual([id]);
  await app.request(path, { method: "DELETE" });
  expect(row()).toEqual(original);
  db.prepare("DELETE FROM events WHERE id IN (?,?)").run(id, other);
});

test("Pixel participants share one recording, with independent removal and hidden visibility", async () => {
  const db = getDb();
  const id = Number(db.prepare(`INSERT INTO events (source,source_id,source_account,type,timestamp,title,raw_data)
    VALUES ('pixel-recorder',?,'','recording:pixel','2026-02-01T12:00:00.000Z','Pixel Recorder','{}')`)
    .run(crypto.randomUUID()).lastInsertRowid);
  const [a] = (await (await edit(id, [], [], "Alice")).json()).contacts;
  const { contacts } = await (await edit(id, [a], [a], "Bob")).json();
  const b = contacts[1];
  const path = (contact: number) => `/api/contacts/${contact}`;
  const linked = (contact: number) => events(path(contact) + "/events");
  expect(await linked(a)).toEqual([id]);
  expect(await linked(b)).toEqual([id]);
  expect((await edit(id, contacts, [a, a])).status).toBe(400);
  await app.request(path(a), { method: "PATCH", body: JSON.stringify({ hidden: true }) });
  expect(await linked(b)).toEqual([]);
  expect(await events("/api/search?source=pixel-recorder")).not.toContain(id);
  expect((await edit(id, contacts, [b])).status).toBe(200);
  expect(await linked(b)).toEqual([id]);
  expect(await linked(a)).toEqual([]);
  expect((await edit(id, [b], [b, a])).status).toBe(400);
  await app.request(path(a), { method: "DELETE" });
  await app.request(path(b), { method: "DELETE" });
  expect(db.prepare("SELECT people FROM events WHERE id=?").get(id)).toEqual({ people: null });
  db.prepare("DELETE FROM events WHERE id=?").run(id);
});
