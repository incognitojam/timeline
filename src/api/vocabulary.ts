import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { getAppStateDb } from "../db/app-state";
import { hiddenEventExclusionClause } from "../db/events";
import { recordingParticipants } from "../db/recording-contacts";
import { validKeyterms, type Vocabulary, type VocabularyContact } from "../shared/keyterms";

const version = { id: z.int().positive(), revision: z.int().positive() };
const fields = {
  title: z.string().trim().min(1).max(80),
  terms: z.array(z.string()).min(1).refine(validKeyterms),
  contactId: z.int().positive().nullable().default(null),
};
const change = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), ...fields }),
  z.strictObject({ action: z.literal("update"), ...version, ...fields }),
  z.strictObject({ action: z.literal("delete"), ...version }),
]);

function linkedContacts(db: Database, recording?: string) {
  if (!recording || !/^\d{1,15}$/.test(recording)) return [];
  const matches = db.query<{ id: number; source: string }, [number]>(
    `SELECT DISTINCT c.id, e.source FROM events e, ${recordingParticipants}
     AND e.id = ? AND e.source IN ('call-recordings', 'pixel-recorder')
     AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")}`
  ).all(Number(recording));
  if (matches.length > 1 && matches[0]?.source === "call-recordings") return [];
  return matches.map(match => match.id);
}

function vocabulary(db: Database, recording?: string): Vocabulary {
  const linked = linkedContacts(db, recording);
  const rows = getAppStateDb().query<{ id: number; revision: number; title: string; terms: string; contactId: number | null }, []>(
    "SELECT id, revision, title, terms, contact_id AS contactId FROM scribe_vocabulary ORDER BY title COLLATE NOCASE, id"
  ).all();
  const ids = [...linked, ...rows.map(row => row.contactId)];
  const people = db.query<VocabularyContact & { hidden: number; is_self: number }, [string]>(
    "SELECT id, display_name AS name, hidden, is_self FROM contacts WHERE id IN (SELECT value FROM json_each(?)) ORDER BY display_name"
  ).all(JSON.stringify(ids));
  const hidden = new Set(people.filter(person => person.hidden).map(person => person.id));
  const visible = people.filter(person => !person.hidden && !person.is_self).map(({ id, name }) => ({ id, name }));
  const contacts = visible.filter(contact => linked.includes(contact.id));
  const lists = rows.flatMap(row => {
    const contact = visible.find(item => item.id === row.contactId);
    if (row.contactId !== null && hidden.has(row.contactId)) return [];
    return [{ ...row, contactId: contact?.id ?? null, terms: JSON.parse(row.terms), contact, suggested: !!contact && linked.includes(contact.id) }];
  });
  return { contacts, lists: lists.sort((a, b) => Number(b.suggested) - Number(a.suggested)) };
}

export function vocabularyRoutes(timeline: Database) {
  return new Hono()
    .use("*", async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
    })
    .get("/", c => c.json(vocabulary(timeline, c.req.query("recording"))))
    .post("/", bodyLimit({ maxSize: 32768 }), async c => {
      const parsed = change.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: "Check the list name and terms." }, 400);
      const input = parsed.data;
      const recording = c.req.query("recording");
      const { contacts, lists } = vocabulary(timeline, recording);
      const previous = input.action === "create" ? null : lists.find(item => item.id === input.id && item.revision === input.revision);
      const stale = () => c.json({ error: "This list or its contact changed. Reopen Vocabulary lists to review it." }, 409);
      if (previous === undefined) return stale();
      if (input.action !== "delete" && input.contactId !== null && previous?.contactId !== input.contactId) {
        const allowed = recording === undefined
          ? timeline.query("SELECT 1 FROM contacts WHERE id = ? AND hidden = 0 AND is_self = 0").get(input.contactId)
          : contacts.some(contact => contact.id === input.contactId);
        if (!allowed) return stale();
      }
      const db = getAppStateDb();
      if (input.action === "create") {
        db.run("INSERT INTO scribe_vocabulary (title, terms, contact_id) VALUES (?, ?, ?)", [input.title, JSON.stringify(input.terms), input.contactId]);
      } else {
        const result = input.action === "delete"
          ? db.run("DELETE FROM scribe_vocabulary WHERE id = ? AND revision = ?", [input.id, input.revision])
          : db.run("UPDATE scribe_vocabulary SET title = ?, terms = ?, contact_id = ?, revision = revision + 1 WHERE id = ? AND revision = ?",
            [input.title, JSON.stringify(input.terms), input.contactId, input.id, input.revision]);
        if (!result.changes) return stale();
      }
      return c.json(vocabulary(timeline, recording));
    });
}
