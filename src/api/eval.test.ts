import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { getAppStateDb } from "../db/app-state";
import type { JudgementSummary } from "../shared/judging";
import { wrapDatabase } from "../db/pool";
import { initDb } from "../db/schema";
import { Database } from "../db/sqlite";
import type { IndexedProfiles } from "../embeddings/search";
import { createEvalRoutes } from "./eval";

const INDEX: IndexedProfiles = {
  model_profile: "stub-model:8",
  model: "stub-model",
  dimensions: 8,
  content_profiles: [{ name: "event-text", version: 1 }],
};

let app: ReturnType<typeof createEvalRoutes>;
let timelineDb: ReturnType<typeof wrapDatabase>;

function post(path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function summary(): Promise<JudgementSummary> {
  return ((await (await app.request("/api/eval/judgements/summary")).json()) as { summary: JudgementSummary }).summary;
}

beforeEach(() => {
  const raw = new Database(":memory:");
  initDb(raw);
  const insert = raw.prepare("INSERT INTO events (id, source, source_id, type, timestamp, title, raw_data) VALUES (?, ?, ?, ?, ?, ?, '{}')");
  insert.run(1, "manual", "n1", "note", "2026-03-01T10:00:00.000Z", "Train tickets to the coast are booked");
  insert.run(2, "spotify", "s1", "listen:track", "2026-03-01T10:05:00.000Z", "Coastline");
  insert.run(3, "google-keep", "k1", "note:text", "2026-02-20T09:00:00.000Z", "Packing list for the coast");
  insert.run(4, "manual", "t1", "transport:train", "2026-03-02T08:00:00.000Z", "Train to the coast");
  timelineDb = wrapDatabase(raw);
  app = createEvalRoutes({ timelineDb, readIndexedProfiles: async () => INDEX });
  getAppStateDb().exec("DELETE FROM eval_cases");
});

afterEach(() => {
  setSystemTime();
});

describe("POST /api/eval/judgements", () => {
  test("saves a judged search as a case, expectations with snapshots, and the pool", async () => {
    const res = await post("/api/eval/judgements", {
      question: "  train tickets to the coast  ",
      shown: [
        { event_id: 1, semantic_rank: 1, keyword_rank: 2 },
        { event_id: 2, semantic_rank: 2, keyword_rank: null },
        { event_id: 3, semantic_rank: null, keyword_rank: 1 },
      ],
      answers: [
        { event_id: 1, grade: 2 },
        { event_id: 3, grade: 1 },
        { event_id: 4, grade: 2 },
      ],
      no_answer: false,
    });
    expect(res.status).toBe(201);
    const { judgement } = (await res.json()) as { judgement: { case_id: number; query_id: number; name: string } };
    expect(judgement.name).toMatch(/^judged-\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    const db = getAppStateDb();
    expect(db.prepare("SELECT category FROM eval_cases WHERE id = ?").get(judgement.case_id)).toEqual({ category: "judged" });
    expect(db.prepare("SELECT text FROM eval_queries WHERE id = ?").get(judgement.query_id)).toEqual({
      text: "train tickets to the coast",
    });
    expect(
      db
        .prepare("SELECT kind, grade, event_id, source, event_timestamp FROM eval_expectations WHERE case_id = ? ORDER BY event_id")
        .all(judgement.case_id),
    ).toEqual([
      { kind: "event", grade: 2, event_id: 1, source: "manual", event_timestamp: "2026-03-01T10:00:00.000Z" },
      { kind: "event", grade: 1, event_id: 3, source: "google-keep", event_timestamp: "2026-02-20T09:00:00.000Z" },
      { kind: "event", grade: 2, event_id: 4, source: "manual", event_timestamp: "2026-03-02T08:00:00.000Z" },
    ]);
    const row = db.prepare("SELECT * FROM eval_judgements WHERE case_id = ?").get(judgement.case_id) as Record<string, unknown>;
    expect(row.query_id).toBe(judgement.query_id);
    expect(row.model_profile).toBe("stub-model:8");
    expect(row.model).toBe("stub-model");
    expect(row.dimensions).toBe(8);
    expect(JSON.parse(row.content_profiles as string)).toEqual(INDEX.content_profiles);
    expect(JSON.parse(row.shown as string)).toHaveLength(3);
    expect(typeof row.judged_at).toBe("string");

    expect(await summary()).toEqual({
      questions: 1,
      no_answer_questions: 0,
      answers: 3,
      found_by_both: 1,
      semantic_only: 0,
      keyword_only: 1,
      found_by_neither: 1,
      semantic_better: 0,
      keyword_better: 1,
      same: 0,
    });
  });

  test("saves 'there is no answer' as a none expectation", async () => {
    const res = await post("/api/eval/judgements", {
      question: "ferry timetable",
      shown: [{ event_id: 2, semantic_rank: 1, keyword_rank: null }],
      answers: [],
      no_answer: true,
    });
    expect(res.status).toBe(201);
    const { judgement } = (await res.json()) as { judgement: { case_id: number } };
    expect(
      getAppStateDb().prepare("SELECT kind, grade, event_id FROM eval_expectations WHERE case_id = ?").all(judgement.case_id),
    ).toEqual([{ kind: "none", grade: 0, event_id: null }]);
    expect(await summary()).toMatchObject({ questions: 1, no_answer_questions: 1, answers: 0, same: 0 });
  });

  test("refuses ids that are not events and writes nothing", async () => {
    const res = await post("/api/eval/judgements", {
      question: "train tickets",
      shown: [{ event_id: 1, semantic_rank: 1, keyword_rank: null }],
      answers: [{ event_id: 999, grade: 2 }],
      no_answer: false,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("Not events: #999");
    expect(getAppStateDb().prepare("SELECT COUNT(*) AS n FROM eval_cases").get()).toEqual({ n: 0 });
  });

  test("refuses a save with neither an answer nor 'no answer'", async () => {
    const res = await post("/api/eval/judgements", {
      question: "train tickets",
      shown: [{ event_id: 1, semantic_rank: 1, keyword_rank: null }],
      answers: [],
      no_answer: false,
    });
    expect(res.status).toBe(400);
  });

  test("refuses ranks outside the top 10 and two results at one rank", async () => {
    for (const shown of [
      [{ event_id: 1, semantic_rank: 11, keyword_rank: null }],
      [
        { event_id: 1, semantic_rank: null, keyword_rank: 1 },
        { event_id: 2, semantic_rank: 2, keyword_rank: 1 },
      ],
    ]) {
      const res = await post("/api/eval/judgements", {
        question: "train tickets",
        shown,
        answers: [{ event_id: 1, grade: 2 }],
        no_answer: false,
      });
      expect(res.status).toBe(400);
    }
  });

  test("answers 503 when semantic search is not configured", async () => {
    app = createEvalRoutes({ timelineDb: wrapDatabase(new Database(":memory:")), readIndexedProfiles: undefined });
    const res = await post("/api/eval/judgements", {
      question: "train tickets",
      shown: [],
      answers: [],
      no_answer: true,
    });
    expect(res.status).toBe(503);
  });

  test("stores two different judgements saved at the same instant", async () => {
    setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
    const names = [];
    for (const event_id of [1, 3]) {
      const res = await post("/api/eval/judgements", {
        question: "train tickets",
        shown: [{ event_id, semantic_rank: 1, keyword_rank: null }],
        answers: [{ event_id, grade: 2 }],
        no_answer: false,
      });
      expect(res.status).toBe(201);
      names.push(((await res.json()) as { judgement: { name: string } }).judgement.name);
    }
    expect(names).toEqual(["judged-2026-03-01T12:00:00.000Z", "judged-2026-03-01T12:00:00.000Z-2"]);
    expect(await summary()).toMatchObject({ questions: 2, answers: 2 });
  });

  test("saving the same judgement again returns the stored one", async () => {
    const body = {
      question: "train tickets",
      shown: [
        { event_id: 1, semantic_rank: 1, keyword_rank: null },
        { event_id: 3, semantic_rank: null, keyword_rank: 1 },
      ],
      answers: [{ event_id: 1, grade: 2 }],
      no_answer: false,
    };
    setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
    const first = await post("/api/eval/judgements", body);
    expect(first.status).toBe(201);
    setSystemTime(new Date("2026-03-01T12:00:05.000Z"));
    const again = await post("/api/eval/judgements", body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(await first.json());

    const regraded = await post("/api/eval/judgements", { ...body, answers: [{ event_id: 1, grade: 1 }] });
    expect(regraded.status).toBe(201);

    app = createEvalRoutes({
      timelineDb,
      readIndexedProfiles: async () => ({ ...INDEX, model_profile: "other-model:8", model: "other-model" }),
    });
    expect((await post("/api/eval/judgements", body)).status).toBe(201);
    expect(await summary()).toMatchObject({ questions: 3, answers: 3 });
  });

  test("deleting the case removes its judgement", async () => {
    const res = await post("/api/eval/judgements", {
      question: "train tickets",
      shown: [{ event_id: 1, semantic_rank: 1, keyword_rank: null }],
      answers: [{ event_id: 1, grade: 2 }],
      no_answer: false,
    });
    const { judgement } = (await res.json()) as { judgement: { case_id: number } };
    expect((await app.request(`/api/eval/cases/${judgement.case_id}`, { method: "DELETE" })).status).toBe(200);
    expect(getAppStateDb().prepare("SELECT COUNT(*) AS n FROM eval_judgements").get()).toEqual({ n: 0 });
    expect(await summary()).toMatchObject({ questions: 0, answers: 0 });
  });
});

describe("GET /api/eval/judgements/summary", () => {
  test("counts an answer once when /eval adds its event again", async () => {
    const res = await post("/api/eval/judgements", {
      question: "coast trip",
      shown: [
        { event_id: 1, semantic_rank: 1, keyword_rank: null },
        { event_id: 3, semantic_rank: null, keyword_rank: 1 },
      ],
      answers: [
        { event_id: 1, grade: 2 },
        { event_id: 3, grade: 2 },
      ],
      no_answer: false,
    });
    const { judgement } = (await res.json()) as { judgement: { case_id: number } };
    await post(`/api/eval/cases/${judgement.case_id}/expectations`, { kind: "event", event_id: 1, grade: 1 });
    expect(await summary()).toMatchObject({ answers: 2, semantic_only: 1, keyword_only: 1, same: 1 });
  });

  test("counts which engine found each answer and which did better per question", async () => {
    // semantic finds both answers, keyword one: semantic better.
    await post("/api/eval/judgements", {
      question: "coast trip",
      shown: [
        { event_id: 1, semantic_rank: 1, keyword_rank: 3 },
        { event_id: 4, semantic_rank: 4, keyword_rank: null },
      ],
      answers: [
        { event_id: 1, grade: 2 },
        { event_id: 4, grade: 2 },
      ],
      no_answer: false,
    });
    // keyword finds the only answer: keyword better.
    const packing = await post("/api/eval/judgements", {
      question: "packing list",
      shown: [
        { event_id: 3, semantic_rank: null, keyword_rank: 1 },
        { event_id: 2, semantic_rank: 1, keyword_rank: null },
      ],
      answers: [{ event_id: 3, grade: 2 }],
      no_answer: false,
    });
    expect(packing.status).toBe(201);
    expect(await summary()).toEqual({
      questions: 2,
      no_answer_questions: 0,
      answers: 3,
      found_by_both: 1,
      semantic_only: 1,
      keyword_only: 1,
      found_by_neither: 0,
      semantic_better: 1,
      keyword_better: 1,
      same: 0,
    });
  });
});
