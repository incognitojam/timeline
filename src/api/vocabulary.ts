import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { getAppStateDb } from "../db/app-state";
import { validKeyterms, type VocabularyList } from "../shared/keyterms";

const version = { id: z.int().positive(), revision: z.int().positive() };
const fields = {
  title: z.string().trim().min(1).max(80),
  terms: z.array(z.string()).min(1).refine(validKeyterms),
};
const change = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), ...fields }),
  z.strictObject({ action: z.literal("update"), ...version, ...fields }),
  z.strictObject({ action: z.literal("delete"), ...version }),
]);

function vocabulary(): VocabularyList[] {
  const rows = getAppStateDb().query<Omit<VocabularyList, "terms"> & { terms: string }, []>(
    "SELECT id, revision, title, terms FROM scribe_vocabulary ORDER BY title COLLATE NOCASE, id"
  ).all();
  return rows.map(row => ({ ...row, terms: JSON.parse(row.terms) }));
}

export const vocabularyRoutes = new Hono()
  .use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  })
  .get("/", c => c.json(vocabulary()))
  .post("/", bodyLimit({ maxSize: 32768 }), async c => {
    const parsed = change.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Check the list name and terms." }, 400);
    const input = parsed.data;
    const db = getAppStateDb();
    if (input.action === "create") {
      db.run("INSERT INTO scribe_vocabulary (title, terms) VALUES (?, ?)", [input.title, JSON.stringify(input.terms)]);
    } else {
      const result = input.action === "delete"
        ? db.run("DELETE FROM scribe_vocabulary WHERE id = ? AND revision = ?", [input.id, input.revision])
        : db.run("UPDATE scribe_vocabulary SET title = ?, terms = ?, revision = revision + 1 WHERE id = ? AND revision = ?",
          [input.title, JSON.stringify(input.terms), input.id, input.revision]);
      if (!result.changes) return c.json({ error: "This list changed. Reopen Vocabulary lists to review it." }, 409);
    }
    return c.json(vocabulary());
  });
