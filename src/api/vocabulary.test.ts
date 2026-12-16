import { expect, test } from "bun:test";
import { getAppStateDb } from "../db/app-state";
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
  const lists = await response.json();
  const list = lists.find((row: { title: string }) => row.title === fields.title);
  try {
    expect(list).toMatchObject(fields);
    const edited = { ...list, title: "Garden show", terms: ["Cosmos"] };
    expect((await change({ action: "update", ...edited })).status).toBe(200);
    expect((await change({ action: "update", ...list })).status).toBe(409);
    const remove = { action: "delete", id: list.id, revision: list.revision };
    expect((await change(remove)).status).toBe(409);
    const result = await app.request(path);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(await result.json()).toContainEqual({ ...edited, revision: 2 });
    expect(await (await change({ ...remove, revision: 2 })).json()).not.toContainEqual(expect.objectContaining({ id: list.id }));
  } finally {
    getAppStateDb().run("DELETE FROM scribe_vocabulary WHERE id = ?", [list.id]);
  }
});
