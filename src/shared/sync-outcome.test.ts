import { Database } from "../db/sqlite";
import { expect, test } from "bun:test";
import { FOUND_NOTHING_NEW_SQL, foundNothingNew, INTERRUPTED_SQL, skipReason, SYNC_INTERRUPTED, wasInterrupted } from "./sync-outcome";

test("the SQL and TypeScript rules agree on every metadata shape", () => {
  const db = new Database(":memory:");
  const cases: [string | null, boolean][] = [
    ['{"skipReason":"No new DM messages","requests":1}', true],
    ['{"requests":0}', false],
    ['{"requests":0,"listing":"app"}', true],
    ['{"requests":"1"}', false],
    ['{"requests":true}', false],
    ['{"requests":{}}', false],
    ['{"guard":"network","skipReason":"offline"}', false],
    ["not json", false],
    [null, false],
  ];
  for (const [metadata, expected] of cases) {
    const row = db.prepare(`SELECT ${FOUND_NOTHING_NEW_SQL} AS quiet FROM (SELECT 1 AS skipped, ? AS metadata)`).get(metadata) as { quiet: number };
    expect([metadata, foundNothingNew(1, metadata)]).toEqual([metadata, expected]);
    expect([metadata, row.quiet === 1]).toEqual([metadata, expected]);
  }
});

test("a skip's reason comes from its metadata, else its error", () => {
  expect(skipReason({ error: null, metadata: '{"skipReason":"offline"}' })).toBe("offline");
  expect(skipReason({ metadata: { skipReason: "offline" } })).toBe("offline");
  expect(skipReason({ error: "Not configured", metadata: "not json" })).toBe("Not configured");
  expect(skipReason({ error: null, metadata: null })).toBeNull();
});

test("the SQL and TypeScript rules agree on which runs were interrupted", () => {
  const db = new Database(":memory:");
  const run = { source: "spotify", success: 0, skipped: 0, error: null, metadata: null };
  const cancelled = '{"cancelled":true}';
  const cases: [Parameters<typeof wasInterrupted>[0], boolean][] = [
    [{ ...run, error: "The operation was aborted.", metadata: cancelled }, true],
    [{ ...run, error: SYNC_INTERRUPTED }, true],
    [{ ...run, success: 1, metadata: '{"stoppedReason":"aborted"}' }, true],
    [{ ...run, success: 1, skipped: 1, metadata: cancelled }, true],
    // Partial progress isn't a finished sync, but a backup that succeeded is complete.
    [{ ...run, success: 1, metadata: cancelled }, true],
    [{ ...run, source: "backup-history", success: 1, metadata: cancelled }, false],
    [{ ...run, source: "backup-history", success: 1, skipped: 1, metadata: cancelled }, true],
    [{ ...run, source: "backup-history", metadata: cancelled }, true],
    [{ ...run, error: "The operation was aborted." }, false],
    [{ ...run, metadata: '{"cancelled":false,"stoppedReason":"time-budget"}' }, false],
    // SQLite reads JSON true as 1.
    [{ ...run, metadata: '{"cancelled":1}' }, true],
    [{ ...run, metadata: '{"cancelled":"true"}' }, false],
    [{ ...run, metadata: "not json" }, false],
    [{ ...run, success: null }, false],
  ];
  for (const [row, expected] of cases) {
    const sql = db.prepare(`SELECT ${INTERRUPTED_SQL} AS interrupted FROM
      (SELECT ? AS source, ? AS success, ? AS skipped, ? AS error, ? AS metadata)`)
      .get(row.source, row.success, row.skipped, row.error, row.metadata) as { interrupted: number };
    expect([row, wasInterrupted(row)]).toEqual([row, expected]);
    expect([row, sql.interrupted]).toEqual([row, Number(expected)]);
  }
});
