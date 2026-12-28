import { expect, test } from "bun:test";
import { Database } from "../../db/sqlite";
import { explain } from "./analyze";
import allowlist from "./allowlist.json";
import { MIN_FULL_SUITE_STATEMENTS } from "./audit";
import type { QueryRecording, RecordedStatement } from "./recorder";
import { statements } from "./sql";

test("distinguishes full walks, selective lookups, aliases, CTEs and automatic indexes", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE events(id INTEGER PRIMARY KEY, title TEXT, timestamp TEXT); CREATE INDEX by_time ON events(timestamp)");
  expect(explain(db, "SELECT * FROM events WHERE title = ?").findings.map(f => f.kind)).toEqual(["table-scan"]);
  expect(explain(db, "SELECT timestamp FROM events ORDER BY timestamp").findings.map(f => f.kind)).toEqual(["index-scan"]);
  expect(explain(db, "SELECT * FROM events WHERE timestamp = ?").findings).toEqual([]);
  expect(explain(db, 'SELECT * FROM events AS "e" WHERE e.title = ?').findings[0]?.table).toBe("events");
  expect(explain(db, "WITH recent AS MATERIALIZED (SELECT * FROM events WHERE title = ?) SELECT * FROM recent").findings.map(f => f.table)).toEqual(["events"]);
  const join = explain(db, "SELECT a.id FROM events a CROSS JOIN events b ON a.title = b.title");
  expect(join.findings.some(f => f.kind === "automatic-index")).toBe(true);
  expect(explain(db, "UPDATE events SET title = ? WHERE timestamp = ?").findings).toEqual([]);
  expect(explain(db, "DELETE FROM events WHERE title = ?").findings[0]?.kind).toBe("table-scan");
});

test("FTS MATCH and rowid searches are not unbounded virtual scans", () => {
  using db = new Database(":memory:");
  db.exec("CREATE VIRTUAL TABLE events_fts USING fts5(title)");
  expect(explain(db, "SELECT * FROM events_fts WHERE events_fts MATCH ?").findings).toEqual([]);
  expect(explain(db, "SELECT * FROM events_fts WHERE rowid = ?").findings).toEqual([]);
  expect(explain(db, "SELECT * FROM events_fts").findings[0]?.kind).toBe("virtual-scan");
});

test("batch normalization preserves literals, operators, bindings and trigger bodies", () => {
  const batch = `-- start\nSELECT 'a ;  b', 1.2e-3 >= ?1, :name || 'x'; /* skip */
    CREATE TRIGGER t AFTER INSERT ON events BEGIN UPDATE events SET title = CASE WHEN title IS NULL THEN ';' ELSE title END; DELETE FROM events WHERE id < 0; END;
    SELECT 2;`;
  const split = statements(batch);
  expect(split).toHaveLength(3);
  using db = new Database(":memory:");
  db.exec("CREATE TABLE events(id INTEGER, title TEXT)");
  expect(db.prepare(split[0]!).get(0, "hello")).toBeDefined();
  db.exec(split[1]!);
  expect(db.prepare(split[2]!).get()).toEqual({ "2": 2 });
});

test("records actual app preparation, preserves bindings and closes, and excludes fixture SQL", async () => {
  const { recordQueryPlans } = await import("./recorder");
  const { initAppStateDb, getTrackImageUrls, setSpotifyResource } = await import("../../db/app-state");
  const finish = recordQueryPlans();
  const db = new Database(":memory:");
  try {
    initAppStateDb(db);
    setSpotifyResource(db, "spotify:track:synthetic", "track", "Synthetic", "https://example.com/cover.png");
    expect(getTrackImageUrls(db, ["spotify:track:synthetic"]).get("spotify:track:synthetic")).toBe("https://example.com/cover.png");
    db.query("SELECT 'fixture-only'").get();
    expect(() => db.query("SELECT * FROM absent_table")).toThrow();
    db.close();
  } finally {
    const result = finish();
    expect(result.records.some(row => row.sql.includes("SELECT uri, image_url"))).toBe(true);
    expect(result.records.some(row => row.sql.includes("fixture-only") || row.sql.includes("absent_table"))).toBe(false);
    expect(result.records.every(row => row.database === "app-state")).toBe(true);
  }
});

test("CTE aliases and VALUES rows do not hide scans of underlying tables", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE events(id INTEGER PRIMARY KEY, title TEXT)");
  expect(explain(db, "WITH lookups(x) AS (VALUES (1), (2)) SELECT * FROM lookups l").findings).toEqual([]);
  expect(explain(db, "WITH grouped AS MATERIALIZED (SELECT * FROM events) SELECT * FROM grouped g").findings.map(f => f.table)).toEqual(["events"]);
  expect(explain(db, "SELECT * FROM main.events e").findings.length).toBeGreaterThan(0);
  expect(() => explain(db, "SELECT * FROM a_missing_runtime_table")).toThrow();
  expect(db.prepare(statements("SELECT x'1234', 0xff, 1.2e-3, 2 << 1")[0]!).get()).toBeDefined();
});

/** Runs the checker on recordings written to files, as the test runs that produce them do. */
async function check(recordings: Partial<QueryRecording>[], ...flags: "--full-suite"[]) {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "query-plan-gate-"));
  const paths = recordings.map((recording, index) => {
    const path = join(directory, `${index}.json`);
    writeFileSync(path, JSON.stringify({ records: [], collectionErrors: [], ...recording }));
    return path;
  });
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "src/testing/query-plans/check.ts", ...flags, ...paths], { env: process.env, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stderr: new TextDecoder().decode(result.stderr) };
}
const recorded = (sql: string, database: RecordedStatement["database"] = "timeline"): RecordedStatement => ({ database, sql, origin: "synthetic gate regression" });

test("the final checker rejects a newly exercised unindexed query and accepts a keyed lookup", async () => {
  const rejected = await check([{ records: [recorded("SELECT id FROM events WHERE title = 'synthetic gate regression'")] }]);
  expect(rejected.exitCode).toBe(1);
  expect(rejected.stderr).toContain("Add an index or rewrite the query");
  expect((await check([{ records: [recorded("SELECT id FROM events WHERE id = ?")] }])).exitCode).toBe(0);
});

test("the final checker reads every recording of a parallel run as one inventory", async () => {
  const keyed = { records: [recorded("SELECT id FROM events WHERE id = ?")] };
  const scan = await check([keyed, { records: [recorded("SELECT id FROM events WHERE title = 'second worker'")] }]);
  expect(scan.exitCode).toBe(1);
  expect(scan.stderr).toContain("second worker");
  const broken = await check([keyed, { collectionErrors: ["second worker's schema read failed"] }]);
  expect(broken.exitCode).toBe(1);
  expect(broken.stderr).toContain("Recorder could not collect SQL: second worker's schema read failed");

  // Some allowances can be stale on this machine's SQLite, so compare with one recording of everything.
  const allowed = [...allowlist.accepted, ...allowlist.underReview].map(({ sql, database }) => recorded(sql, database as RecordedStatement["database"]));
  const others = Array.from({ length: MIN_FULL_SUITE_STATEMENTS }, (_, id) => recorded(`SELECT id FROM events WHERE id = ${id}`));
  const middle = Math.ceil(allowed.length / 2);
  const first = { records: [...others, ...allowed.slice(0, middle)] };
  const second = { records: allowed.slice(middle) };
  const together = await check([first, second], "--full-suite");
  expect(together).toEqual(await check([{ records: [...first.records, ...second.records] }], "--full-suite"));
  const stale = (result: { stderr: string }) => result.stderr.match(/Stale allowance/g)?.length ?? 0;
  expect(stale(await check([first], "--full-suite"))).toBeGreaterThan(stale(together));
});

test("bare SEARCH for an unindexed aggregate is a table scan", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE events(title TEXT)");
  const plan = explain(db, "SELECT MAX(title) FROM events");
  expect(plan.details).toEqual(["SEARCH events"]);
  expect(plan.findings).toEqual([{ table: "events", kind: "table-scan", detail: "SEARCH events" }]);
});
