import { describe, expect, it } from "bun:test";
import { wrapDatabase } from "../db/pool";
import { Database } from "../db/sqlite";
import { evaluatePassages } from "../scripts/eval-semantic-search";
import type { EvalExpectation } from "../db/eval";
import { aggregateEvalQueryScores, matchesEvalExpectation, scoreConversationCoverage, scoreEvalQuery, scorePassages } from "./scoring";

function expectation(overrides: Partial<EvalExpectation>): EvalExpectation {
  return {
    id: 1,
    case_id: 1,
    kind: "event",
    grade: 2,
    event_id: 1,
    source: null,
    event_timestamp: null,
    conversation_id: null,
    start_timestamp: null,
    end_timestamp: null,
    note: null,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("retrieval eval scoring", () => {
  it("matches an expected event and scores its grade-2 rank", () => {
    const score = scoreEvalQuery([expectation({ event_id: 42 })], [
      { event_id: 9, conversation_id: null, timestamp: null },
      { event_id: 42, conversation_id: null, timestamp: null },
    ]);

    expect(score).toMatchObject({
      recall_at_10: 1,
      mrr: 0.5,
      first_grade_2_rank: 2,
      negatives_retrieved: 0,
    });
  });

  it("matches a range by conversation id", () => {
    const range = expectation({
      kind: "range",
      event_id: null,
      conversation_id: "conversation-1",
      start_timestamp: "2026-01-01T00:00:00Z",
      end_timestamp: "2026-01-01T01:00:00Z",
    });

    expect(matchesEvalExpectation(range, {
      event_id: 2,
      conversation_id: "conversation-1",
      timestamp: "2025-01-01T00:00:00Z",
    })).toBe(true);
  });

  it("matches a range by timestamp window", () => {
    const range = expectation({
      kind: "range",
      event_id: null,
      conversation_id: null,
      start_timestamp: "2026-01-01T00:00:00Z",
      end_timestamp: "2026-01-01T01:00:00Z",
    });

    expect(matchesEvalExpectation(range, {
      event_id: 2,
      conversation_id: null,
      timestamp: "2026-01-01T00:30:00Z",
    })).toBe(true);
  });

  it("keeps none expectations scorable based on positive matches", () => {
    const none = expectation({ kind: "none", grade: 0, event_id: null });
    expect(scoreEvalQuery([none], [{ event_id: 7, conversation_id: null, timestamp: null }])).toMatchObject({
      recall_at_10: 1,
      none_score: 1,
    });

    const positive = expectation({ id: 2, event_id: 7, grade: 1 });
    expect(scoreEvalQuery([none, positive], [{ event_id: 7, conversation_id: null, timestamp: null }])).toMatchObject({
      recall_at_10: 1,
      none_score: 0,
    });
  });

  it("marks queries without expectations as unlabelled and unscorable", () => {
    expect(scoreEvalQuery([], [{ event_id: 7, conversation_id: null, timestamp: null }])).toMatchObject({
      scorable: false,
      skip_reason: "unlabelled",
      recall_at_10: null,
      mrr: null,
    });
  });

  it("averages only scored queries", () => {
    const scored = scoreEvalQuery([expectation({ event_id: 7 })], [
      { event_id: 7, conversation_id: null, timestamp: null },
    ]);
    const unlabelled = scoreEvalQuery([], []);

    expect(aggregateEvalQueryScores([scored, unlabelled])).toEqual({
      query_count: 1,
      skipped_query_count: 1,
      recall_at_10: 1,
      mrr: 1,
    });
  });

  it("counts retrieved grade-0 expectations", () => {
    const negative = expectation({ grade: 0, event_id: 3 });
    expect(scoreEvalQuery([negative], [{ event_id: 3, conversation_id: null, timestamp: null }])).toMatchObject({
      negatives_retrieved: 1,
    });
  });

  it("reports zero MRR without a grade-2 hit", () => {
    const partial = expectation({ grade: 1, event_id: 3 });
    expect(scoreEvalQuery([partial], [{ event_id: 3, conversation_id: null, timestamp: null }])).toMatchObject({
      recall_at_10: 1,
      mrr: 0,
      first_grade_2_rank: null,
    });
  });

  it("matches a conversation-window hit by any of its own messages or by its span", () => {
    const window = {
      event_id: 7,
      event_ids: [7, 8, 9],
      conversation_id: "conversation-2",
      timestamp: "2026-01-01T00:50:00Z",
      end_timestamp: "2026-01-01T01:10:00Z",
    };
    expect(matchesEvalExpectation(expectation({ event_id: 9 }), window)).toBe(true);
    expect(matchesEvalExpectation(expectation({ event_id: 10 }), window)).toBe(false);
    // The window starts before the range and ends inside it.
    expect(matchesEvalExpectation(expectation({
      kind: "range",
      event_id: null,
      start_timestamp: "2026-01-01T01:00:00Z",
      end_timestamp: "2026-01-01T02:00:00Z",
    }), window)).toBe(true);
  });

  it("counts the expected conversations that reach the top k", () => {
    const conversations = ["c1", "c2", "c3"].map((conversation_id, index) => expectation({
      id: index + 1,
      kind: "range",
      event_id: null,
      conversation_id,
      start_timestamp: "2026-01-01T00:00:00Z",
      end_timestamp: "2026-01-02T00:00:00Z",
    }));
    const hits = ["c2", "other", "c1", "c3"].map((conversation_id, index) => ({
      event_id: index + 1,
      conversation_id,
      timestamp: null,
    }));
    expect(scoreConversationCoverage(conversations, hits, 3)).toEqual({ expected: 3, found: 2 });
    expect(scoreConversationCoverage([expectation({ event_id: 1 })], hits, 3)).toBeNull();
    // A conversation id is only unique within its source.
    const discordOnly = [expectation({ kind: "range", event_id: null, source: "discord", conversation_id: "c1" })];
    expect(scoreConversationCoverage(discordOnly, [{ event_id: 1, source: "skype", conversation_id: "c1", timestamp: null }], 3))
      .toEqual({ expected: 1, found: 0 });
  });

  it("requires all passage constraints and counts unique messages outside the labels", () => {
    const target = expectation({ kind: "range", source: "discord", conversation_id: "room", event_id: null,
      start_timestamp: "2026-01-01T00:00:00Z", end_timestamp: "2026-01-01T00:01:00Z" });
    const match = { source: "discord", conversation_id: "room", timestamp: "2026-01-01T01:01:00+01:00", id: 1 };
    const other = [
      { ...match, id: 2, timestamp: "2025-12-31T23:59:59Z" },
      { ...match, id: 3, timestamp: "2026-01-01T00:01:01Z" },
      { ...match, id: 4, conversation_id: "another-room" },
      { ...match, id: 5, source: "sms" },
      { ...match, id: 6, timestamp: null },
    ];
    expect(scorePassages([target], other)).toEqual({ expected: 1, found: 0, retrieved_events: 5, matched_events: 0 });
    expect(scorePassages([target, expectation({ event_id: 1 })], [match, match, ...other]))
      .toEqual({ expected: 2, found: 2, retrieved_events: 6, matched_events: 1 });
    expect(scorePassages([target], [])).toEqual({ expected: 1, found: 0, retrieved_events: 0, matched_events: 0 });
    expect(scorePassages([{ ...target, grade: 0 }], [match])).toBeNull();
    for (const end_timestamp of ["invalid", "2026-02-29", "2025-12-31"]) {
      expect(scorePassages([{ ...target, end_timestamp }], [match])).toBe("Invalid time range in case 1, expectation 1");
    }
    expect(scorePassages([target], [{ ...match, timestamp: "2026-01-01 00:01:00" }])).toMatchObject({ found: 1 });
    expect(scorePassages([target], [{ ...match, timestamp: "2026-01-01T00:01:00.000999Z" }])).toMatchObject({ found: 0 });
    expect(scorePassages([expectation({ event_timestamp: "2025-01-01" })], [match])).toMatchObject({ found: 0 });
  });

  it("checks primary window members within k, skipping stale windows without losing other scores", async () => {
    using db = new Database(":memory:");
    db.exec(`CREATE TABLE events(id INTEGER, source, source_account, conversation_id, timestamp);
      INSERT INTO events VALUES (1,'discord',NULL,'room',NULL),(2,'discord',NULL,'room',NULL)`);
    const read = wrapDatabase(db);
    const window = { kind: "window" as const, source: "discord", sourceAccount: null, conversation_id: "room",
      event_id: 1, event_ids: [1, 2], timestamp: null, distance: 0 };
    const hits = [{ kind: "event" as const, event_id: 1, conversation_id: "room", timestamp: null, distance: 0 }, window];
    const labels = [expectation({ event_id: 2 })];
    expect(await evaluatePassages(read, labels, hits, 1)).toMatchObject({ passage_coverage: { found: 0 } });
    expect(await evaluatePassages(read, labels, hits, 2)).toMatchObject({ passage_coverage: { found: 1, retrieved_events: 2 } });
    const missing = { ...window, event_ids: [1, 3] };
    expect(await evaluatePassages(read, labels, [missing], 1)).toEqual({ passage_coverage: null, passage_skip_reason: "Missing indexed event" });
    expect(await evaluatePassages(read, [], [missing], 1)).toEqual({ passage_coverage: null });
    for (const hit of [{ ...window, conversation_id: "other" }, { ...window, sourceAccount: "other" }]) {
      expect(await evaluatePassages(read, labels, [hit], 1)).toEqual({ passage_coverage: null, passage_skip_reason: "Stale window membership" });
      expect(await evaluatePassages(read, [], [hit], 1)).toEqual({ passage_coverage: null });
    }
  });
});
