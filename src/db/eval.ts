/**
 * Retrieval eval store: CRUD over eval_cases / eval_queries / eval_expectations
 * in app-state.db. Schema in app-state.ts.
 */

import type { Database } from "bun:sqlite";
import type { IndexedProfiles } from "../embeddings/search";
import { JUDGE_DEPTH, type JudgementInput, type JudgementSummary, type ShownResult } from "../shared/judging";

export interface EvalCase {
  id: number;
  name: string;
  category: string;
  notes: string | null;
  created_at: string;
}

export interface EvalCaseSummary extends EvalCase {
  query_count: number;
  expectation_count: number;
}

export interface EvalQuery {
  id: number;
  case_id: number;
  text: string;
}

export type EvalExpectationKind = "event" | "range" | "none";

export interface EvalExpectation {
  id: number;
  case_id: number;
  kind: EvalExpectationKind;
  grade: number;
  event_id: number | null;
  source: string | null;
  event_timestamp: string | null;
  conversation_id: string | null;
  start_timestamp: string | null;
  end_timestamp: string | null;
  note: string | null;
  created_at: string;
}

export interface EvalExpectationInput {
  kind: EvalExpectationKind;
  grade?: number;
  event_id?: number;
  source?: string;
  event_timestamp?: string;
  conversation_id?: string;
  start_timestamp?: string;
  end_timestamp?: string;
  note?: string;
}

export interface EvalCaseDetail extends EvalCase {
  queries: EvalQuery[];
  expectations: EvalExpectation[];
}

function assertNonEmpty(value: string | undefined, field: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`${field} is required`);
  return trimmed;
}

/** Shape-check an expectation for its kind before it reaches SQL. */
export function validateExpectationInput(input: EvalExpectationInput): EvalExpectationInput {
  if (input.grade !== undefined && (!Number.isInteger(input.grade) || input.grade < 0 || input.grade > 2)) {
    throw new Error("grade must be 0, 1 or 2");
  }
  switch (input.kind) {
    case "event":
      if (!Number.isInteger(input.event_id) || (input.event_id ?? 0) <= 0) {
        throw new Error("event expectations require a positive event_id");
      }
      return input;
    case "range":
      assertNonEmpty(input.start_timestamp, "start_timestamp");
      assertNonEmpty(input.end_timestamp, "end_timestamp");
      return input;
    case "none":
      return input;
    default:
      throw new Error(`Unknown expectation kind: ${String(input.kind)}`);
  }
}

export function listEvalCases(db: Database): EvalCaseSummary[] {
  return db
    .prepare(
      `SELECT c.id, c.name, c.category, c.notes, c.created_at,
        (SELECT COUNT(*) FROM eval_queries q WHERE q.case_id = c.id) AS query_count,
        (SELECT COUNT(*) FROM eval_expectations e WHERE e.case_id = c.id) AS expectation_count
       FROM eval_cases c
       ORDER BY c.category, c.name`
    )
    .all() as EvalCaseSummary[];
}

export function getEvalCase(db: Database, id: number): EvalCaseDetail | null {
  const evalCase = db.prepare("SELECT * FROM eval_cases WHERE id = ?").get(id) as EvalCase | null;
  if (!evalCase) return null;
  const queries = db
    .prepare("SELECT id, case_id, text FROM eval_queries WHERE case_id = ? ORDER BY id")
    .all(id) as EvalQuery[];
  const expectations = db
    .prepare("SELECT * FROM eval_expectations WHERE case_id = ? ORDER BY id")
    .all(id) as EvalExpectation[];
  return { ...evalCase, queries, expectations };
}

export function createEvalCase(
  db: Database,
  input: { name: string; category: string; notes?: string; queries?: string[] }
): EvalCaseDetail {
  const name = assertNonEmpty(input.name, "name");
  const category = assertNonEmpty(input.category, "category");
  const id = db.transaction(() => {
    const result = db
      .prepare("INSERT INTO eval_cases (name, category, notes) VALUES (?, ?, ?)")
      .run(name, category, input.notes?.trim() || null);
    const caseId = Number(result.lastInsertRowid);
    for (const text of input.queries ?? []) {
      addEvalQuery(db, caseId, text);
    }
    return caseId;
  })();
  const detail = getEvalCase(db, id);
  if (!detail) throw new Error(`Eval case ${id} vanished after insert`);
  return detail;
}

export function updateEvalCase(
  db: Database,
  id: number,
  input: { name?: string; category?: string; notes?: string | null }
): EvalCase | null {
  const existing = db.prepare("SELECT * FROM eval_cases WHERE id = ?").get(id) as EvalCase | null;
  if (!existing) return null;
  const name = input.name !== undefined ? assertNonEmpty(input.name, "name") : existing.name;
  const category = input.category !== undefined ? assertNonEmpty(input.category, "category") : existing.category;
  const notes = input.notes !== undefined ? (input.notes?.trim() || null) : existing.notes;
  db.prepare("UPDATE eval_cases SET name = ?, category = ?, notes = ? WHERE id = ?").run(name, category, notes, id);
  return { ...existing, name, category, notes };
}

export function deleteEvalCase(db: Database, id: number): boolean {
  return db.prepare("DELETE FROM eval_cases WHERE id = ?").run(id).changes > 0;
}

export function addEvalQuery(db: Database, caseId: number, text: string): EvalQuery {
  const trimmed = assertNonEmpty(text, "query text");
  const result = db
    .prepare("INSERT INTO eval_queries (case_id, text) VALUES (?, ?)")
    .run(caseId, trimmed);
  return { id: Number(result.lastInsertRowid), case_id: caseId, text: trimmed };
}

export function deleteEvalQuery(db: Database, id: number): boolean {
  return db.prepare("DELETE FROM eval_queries WHERE id = ?").run(id).changes > 0;
}

export function addEvalExpectation(db: Database, caseId: number, input: EvalExpectationInput): EvalExpectation {
  const valid = validateExpectationInput(input);
  const result = db
    .prepare(
      `INSERT INTO eval_expectations
        (case_id, kind, grade, event_id, source, event_timestamp, conversation_id, start_timestamp, end_timestamp, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      caseId,
      valid.kind,
      valid.grade ?? 2,
      valid.event_id ?? null,
      valid.source ?? null,
      valid.event_timestamp ?? null,
      valid.conversation_id ?? null,
      valid.start_timestamp ?? null,
      valid.end_timestamp ?? null,
      valid.note?.trim() || null
    );
  const row = db
    .prepare("SELECT * FROM eval_expectations WHERE id = ?")
    .get(Number(result.lastInsertRowid)) as EvalExpectation | null;
  if (!row) throw new Error("Eval expectation vanished after insert");
  return row;
}

export function updateEvalExpectation(
  db: Database,
  id: number,
  input: { grade?: number; note?: string | null }
): EvalExpectation | null {
  const existing = db.prepare("SELECT * FROM eval_expectations WHERE id = ?").get(id) as EvalExpectation | null;
  if (!existing) return null;
  if (input.grade !== undefined && (!Number.isInteger(input.grade) || input.grade < 0 || input.grade > 2)) {
    throw new Error("grade must be 0, 1 or 2");
  }
  const grade = input.grade ?? existing.grade;
  const note = input.note !== undefined ? (input.note?.trim() || null) : existing.note;
  db.prepare("UPDATE eval_expectations SET grade = ?, note = ? WHERE id = ?").run(grade, note, id);
  return { ...existing, grade, note };
}

export function deleteEvalExpectation(db: Database, id: number): boolean {
  return db.prepare("DELETE FROM eval_expectations WHERE id = ?").run(id).changes > 0;
}

/** An answer's (source, timestamp) at save time, read from timeline.db. */
export interface EventSnapshot {
  source: string;
  timestamp: string | null;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isRank(value: unknown): value is number | null {
  return value === null || (isPositiveInteger(value) && value <= JUDGE_DEPTH);
}

/** Shape-check a judgement from the browser; event ids are checked against timeline.db by the caller. */
export function validateJudgementInput(body: unknown): JudgementInput {
  const input = (body ?? {}) as Partial<Record<keyof JudgementInput, unknown>>;
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) throw new Error("question is required");
  if (!Array.isArray(input.shown) || !Array.isArray(input.answers)) {
    throw new Error("shown and answers must be lists");
  }
  const shown: ShownResult[] = input.shown.map((item: Partial<ShownResult>) => {
    if (!isPositiveInteger(item?.event_id) || !isRank(item.semantic_rank) || !isRank(item.keyword_rank)) {
      throw new Error(`each shown result needs an event_id and, for each engine, a rank from 1 to ${JUDGE_DEPTH} or null`);
    }
    if (item.semantic_rank === null && item.keyword_rank === null) {
      throw new Error(`event ${item.event_id} was shown by neither engine`);
    }
    return { event_id: item.event_id, semantic_rank: item.semantic_rank, keyword_rank: item.keyword_rank };
  });
  const answers = input.answers.map((item: { event_id?: unknown; grade?: unknown }) => {
    if (!isPositiveInteger(item?.event_id) || (item.grade !== 1 && item.grade !== 2)) {
      throw new Error("each answer needs an event_id and a grade of 1 or 2");
    }
    return { event_id: item.event_id, grade: item.grade as 1 | 2 };
  });
  for (const [label, ids] of [["shown", shown], ["answers", answers]] as const) {
    if (new Set(ids.map((item) => item.event_id)).size !== ids.length) throw new Error(`${label} lists an event twice`);
  }
  for (const engine of ["semantic_rank", "keyword_rank"] as const) {
    const ranks = shown.map((item) => item[engine]).filter((rank) => rank !== null);
    if (new Set(ranks).size !== ranks.length) throw new Error(`two shown results share a ${engine}`);
  }
  const noAnswer = input.no_answer === true;
  if (noAnswer && answers.length > 0) throw new Error("a search with no answer cannot also have answers");
  if (!noAnswer && answers.length === 0) throw new Error("mark an answer, or say there is no answer");
  return { question, shown, answers, no_answer: noAnswer };
}

/**
 * Save one judged search as an eval case in the `judged` category, with its
 * phrasing, one expectation per answer (or a `none` one), and the judgement
 * row, all in one transaction. `snapshots` must hold every answer's event.
 *
 * Saving the same judgement again (same question, model, pool and marks, as
 * when a save is retried after its reply was lost) returns the stored one with
 * `created: false` rather than counting the question twice.
 */
export function saveJudgement(
  db: Database,
  input: JudgementInput,
  snapshots: ReadonlyMap<number, EventSnapshot>,
  index: IndexedProfiles,
  now = new Date(),
): { case_id: number; query_id: number; name: string; created: boolean } {
  const shown = JSON.stringify(input.shown);
  const marks = (rows: Array<{ kind: string; grade: number; event_id: number | null }>) =>
    rows.map((row) => `${row.kind}:${row.grade}:${row.event_id}`).sort().join(",");
  const wanted = marks(
    input.no_answer
      ? [{ kind: "none", grade: 0, event_id: null }]
      : input.answers.map((answer) => ({ kind: "event", ...answer })),
  );
  return db.transaction(() => {
    const candidates = db.prepare(
      `SELECT c.id AS case_id, q.id AS query_id, c.name
       FROM eval_judgements j JOIN eval_queries q ON q.id = j.query_id JOIN eval_cases c ON c.id = j.case_id
       WHERE q.text = ? AND j.shown = ? AND j.model_profile = ?`,
    ).all(input.question, shown, index.model_profile) as Array<{ case_id: number; query_id: number; name: string }>;
    const expectationsOf = db.prepare("SELECT kind, grade, event_id FROM eval_expectations WHERE case_id = ?");
    const same = candidates.find(
      (row) => marks(expectationsOf.all(row.case_id) as Parameters<typeof marks>[0]) === wanted,
    );
    if (same) return { ...same, created: false };

    // Names only resolve to the millisecond; two saves in one share a base.
    const base = `judged-${now.toISOString()}`;
    const taken = db.prepare("SELECT 1 FROM eval_cases WHERE name = ?");
    let name = base;
    for (let n = 2; taken.get(name); n++) name = `${base}-${n}`;
    const caseId = Number(
      db.prepare("INSERT INTO eval_cases (name, category) VALUES (?, 'judged')").run(name).lastInsertRowid,
    );
    const query = addEvalQuery(db, caseId, input.question);
    if (input.no_answer) addEvalExpectation(db, caseId, { kind: "none", grade: 0 });
    for (const answer of input.answers) {
      const snapshot = snapshots.get(answer.event_id);
      if (!snapshot) throw new Error(`No snapshot for event ${answer.event_id}`);
      addEvalExpectation(db, caseId, {
        kind: "event",
        grade: answer.grade,
        event_id: answer.event_id,
        source: snapshot.source,
        event_timestamp: snapshot.timestamp ?? undefined,
      });
    }
    db.prepare(
      `INSERT INTO eval_judgements (case_id, query_id, model_profile, model, dimensions, content_profiles, shown)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      caseId,
      query.id,
      index.model_profile,
      index.model,
      index.dimensions,
      JSON.stringify(index.content_profiles),
      shown,
    );
    return { case_id: caseId, query_id: query.id, name, created: true };
  }).immediate();
}

export function getJudgementSummary(db: Database): JudgementSummary {
  const judgements = db.prepare("SELECT case_id, shown FROM eval_judgements").all() as Array<{
    case_id: number;
    shown: string;
  }>;
  const expectationsFor = db.prepare(
    "SELECT kind, grade, event_id FROM eval_expectations WHERE case_id = ?",
  );
  const summary: JudgementSummary = {
    questions: judgements.length,
    no_answer_questions: 0,
    answers: 0,
    found_by_both: 0,
    semantic_only: 0,
    keyword_only: 0,
    found_by_neither: 0,
    semantic_better: 0,
    keyword_better: 0,
    same: 0,
  };
  for (const judgement of judgements) {
    const shown = new Map((JSON.parse(judgement.shown) as ShownResult[]).map((item) => [item.event_id, item]));
    const expectations = expectationsFor.all(judgement.case_id) as Array<
      Pick<EvalExpectation, "kind" | "grade" | "event_id">
    >;
    // /eval can add the same event twice; an answer is counted once.
    const answers = [
      ...new Set(
        expectations.flatMap((e) => (e.kind === "event" && e.grade >= 1 && e.event_id !== null ? [e.event_id] : [])),
      ),
    ];
    if (answers.length === 0) {
      if (expectations.some((e) => e.kind === "none")) summary.no_answer_questions++;
      continue;
    }
    let semantic = 0;
    let keyword = 0;
    for (const eventId of answers) {
      const item = shown.get(eventId);
      const bySemantic = item?.semantic_rank != null;
      const byKeyword = item?.keyword_rank != null;
      if (bySemantic) semantic++;
      if (byKeyword) keyword++;
      if (bySemantic && byKeyword) summary.found_by_both++;
      else if (bySemantic) summary.semantic_only++;
      else if (byKeyword) summary.keyword_only++;
      else summary.found_by_neither++;
    }
    summary.answers += answers.length;
    if (semantic > keyword) summary.semantic_better++;
    else if (keyword > semantic) summary.keyword_better++;
    else summary.same++;
  }
  return summary;
}
