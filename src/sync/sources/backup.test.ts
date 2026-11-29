import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "../../db/sqlite";
import { backupDatabase } from "./backup";

const TIMELINE_DB_PATH = process.env.TIMELINE_DB_PATH!;

let backupDir: string;

beforeAll(() => {
  backupDir = join(tmpdir(), `backup-test-${Date.now()}`);
  mkdirSync(backupDir, { recursive: true });

  // Ensure timeline.db has tables (VACUUM INTO needs a valid DB)
  const db = new Database(TIMELINE_DB_PATH);
  db.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY)");
  db.close();
});

afterAll(() => {
  rmSync(backupDir, { recursive: true, force: true });
});

describe("backupDatabase", () => {
  test("backs up a database", async () => {
    const result = await backupDatabase({
      dbPath: TIMELINE_DB_PATH,
      destination: backupDir,
      prefix: "timeline",
      keepCount: 24,
    });

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.backupPath).toBeString();
    expect(result.backupPath).toMatch(/timeline-.*\.db$/);
    expect(result.sizeMB).toBeNumber();

    const files = readdirSync(backupDir);
    expect(files.some((f) => f.startsWith("timeline-") && f.endsWith(".db"))).toBe(true);
  });

  test("fails when source database is missing", async () => {
    const freshDir = join(backupDir, "missing-db");
    mkdirSync(freshDir, { recursive: true });

    const result = await backupDatabase({
      dbPath: "/nonexistent/path/timeline.db",
      destination: freshDir,
      prefix: "timeline",
      keepCount: 24,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Database not found");

    rmSync(freshDir, { recursive: true, force: true });
  });

  test("cleans up old backups beyond keepCount", async () => {
    const cleanDir = join(backupDir, "cleanup-test");
    mkdirSync(cleanDir, { recursive: true });

    // Create fake old backups, dated by mtime as cleanup orders them
    for (let i = 0; i < 5; i++) {
      const path = join(cleanDir, `timeline-2020-01-0${i + 1}T00-00-00.db`);
      writeFileSync(path, "");
      const mtime = new Date(`2020-01-0${i + 1}T00:00:00Z`);
      utimesSync(path, mtime, mtime);
    }

    const result = await backupDatabase({
      dbPath: TIMELINE_DB_PATH,
      destination: cleanDir,
      prefix: "timeline",
      keepCount: 2,
    });

    expect(result.success).toBe(true);
    // keepCount=2: 5 old + 1 new = 6, keep the 2 newest → 4 deleted
    expect(result.deleted).toBe(4);
    expect(result.backupPath).toBeString();

    const remaining = readdirSync(cleanDir).filter((f) => f.startsWith("timeline-") && f.endsWith(".db"));
    expect(remaining.sort()).toEqual(["timeline-2020-01-05T00-00-00.db", basename(result.backupPath ?? "")].sort());

    rmSync(cleanDir, { recursive: true, force: true });
  });
});

test("an app-state backup is refused, and nothing written, while an OAuth token row remains", async () => {
  const { initAppStateDb, setSyncState } = await import("../../db/app-state");
  const { oauthRowsBlockingBackup } = await import("../../lib/oauth-tokens");
  const dir = join(tmpdir(), `backup-refuse-${Date.now()}`);
  mkdirSync(join(dir, "dest"), { recursive: true });
  const dbPath = join(dir, "app-state.db");
  const db = new Database(dbPath);
  initAppStateDb(db);
  setSyncState(db, "trakt", { access_token: "test-access", expires_at: 0 });
  db.close();
  try {
    // Left by a run that died mid-check.
    mkdirSync(join(dir, ".backup-check"), { recursive: true });
    writeFileSync(join(dir, ".backup-check", "app-state-left-behind.db"), "test-left-behind");
    const refused = await backupDatabase({ dbPath, destination: join(dir, "dest"), prefix: "app-state", keepCount: 3, refuse: oauthRowsBlockingBackup });
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("(trakt)");
    expect(readdirSync(join(dir, "dest"))).toEqual([]);
    // Checked beside the database, and gone once checked.
    expect(readdirSync(join(dir, ".backup-check"))).toEqual([]);

    const cleared = new Database(dbPath);
    cleared.run("DELETE FROM sync_state");
    cleared.close();
    expect((await backupDatabase({ dbPath, destination: join(dir, "dest"), prefix: "app-state", keepCount: 3, refuse: oauthRowsBlockingBackup })).success).toBe(true);
    expect(readdirSync(join(dir, "dest"))).toEqual([expect.stringMatching(/^app-state-.*\.db$/)]);
    expect(readdirSync(join(dir, ".backup-check"))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
