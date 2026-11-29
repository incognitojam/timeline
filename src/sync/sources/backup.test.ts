import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, rmSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "../../db/sqlite";
import { backupDatabase, backupSyncSource, truncateTimelineWal } from "./backup";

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

  test("the timeline backup copies timeline.db whole, then truncates its WAL", async () => {
    const db = new Database(TIMELINE_DB_PATH);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
      // A write to the header page, which nothing else here reads.
      db.exec("PRAGMA application_id = 7");
      expect(statSync(`${TIMELINE_DB_PATH}-wal`).size).toBeGreaterThan(0);
      const destination = join(backupDir, "wal");

      const result = await backupSyncSource.sync({ verbose: false, config: { sources: { backup: { destination } } } });

      expect(result.error).toBeUndefined();
      expect(statSync(`${TIMELINE_DB_PATH}-wal`).size).toBe(0);
      const copy = new Database(result.metadata?.backupPath as string, { readonly: true });
      try {
        expect(copy.query("PRAGMA application_id").get()).toEqual({ application_id: 7 });
      } finally {
        copy.close();
      }
    } finally {
      db.exec("PRAGMA application_id = 0; PRAGMA wal_autocheckpoint = 1000");
      db.close();
    }
  });

  test("the WAL is left alone after a copy that was app-state, or a failed one", () => {
    const db = new Database(TIMELINE_DB_PATH);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA application_id = 8");
      const before = statSync(`${TIMELINE_DB_PATH}-wal`).size;
      expect(before).toBeGreaterThan(0);
      truncateTimelineWal({ success: true, appState: true, durationMs: 0 });
      truncateTimelineWal({ success: false, durationMs: 0 });
      expect(statSync(`${TIMELINE_DB_PATH}-wal`).size).toBe(before);
    } finally {
      db.exec("PRAGMA application_id = 0; PRAGMA wal_autocheckpoint = 1000");
      db.close();
    }
  });

  test("the timeline copy never writes through a link at its name", async () => {
    const dir = join(backupDir, "dangling");
    mkdirSync(dir, { recursive: true });
    const target = join(backupDir, "dangling-target.db");
    for (let second = 0; second < 3; second++) {
      const stamp = new Date(Date.now() + second * 1000).toISOString().replace(/[:.]/g, "-").slice(0, 19);
      symlinkSync(target, join(dir, `timeline-${stamp}.db`));
    }
    const result = await backupDatabase({ dbPath: TIMELINE_DB_PATH, destination: dir, prefix: "timeline", keepCount: 24 });
    expect(result.error).toEndWith("already exists");
    expect(existsSync(target)).toBe(false);
  });

  test("a timeline backup never prunes a live app-state database kept under a backup's name", () => {
    const dir = join(backupDir, "live-elsewhere");
    const data = join(dir, "data");
    const destination = join(dir, "nas");
    mkdirSync(data, { recursive: true });
    mkdirSync(destination, { recursive: true });
    const timeline = new Database(join(data, "timeline.db"));
    timeline.exec("CREATE TABLE events (id INTEGER PRIMARY KEY)");
    timeline.close();
    // The live app-state.db is a link to an older-looking "backup" in the destination.
    const kept = join(destination, "timeline-2020-01-01T00-00-00.db");
    const appState = new Database(kept);
    appState.exec("CREATE TABLE sync_state (source TEXT PRIMARY KEY, state TEXT)");
    appState.prepare("INSERT INTO sync_state VALUES ('trakt', ?)").run('{"refresh_token":"test-refresh-live"}');
    appState.close();
    utimesSync(kept, new Date(2020, 0, 1), new Date(2020, 0, 1));
    symlinkSync(kept, join(data, "app-state.db"));

    const run = Bun.spawnSync([process.execPath, "src/sync/sources/backup.ts", destination, "1"], {
      env: { ...process.env, TIMELINE_DB_PATH: join(data, "timeline.db") },
    });

    expect(run.exitCode).toBe(0);
    const live = new Database(join(data, "app-state.db"), { readonly: true });
    try {
      expect(live.query("SELECT state FROM sync_state").get()).toEqual({ state: '{"refresh_token":"test-refresh-live"}' });
    } finally {
      live.close();
    }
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
