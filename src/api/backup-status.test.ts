import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import { initAppStateDb } from "../db/app-state";
import { Database } from "../db/sqlite";
import { upsertSyncSourcePatch } from "../sync/config";
import { getBackupStatus } from "./backup-status";
import { app } from "./index";

test("GET /api/status/backups requires authentication and forbids caching", async () => {
  const previous = process.env.AUTH_PASSWORD;
  const path = "/api/status/backups";
  try {
    process.env.AUTH_PASSWORD = crypto.randomUUID();
    expect((await app.request(path)).status).toBe(401);
    const headers = { Authorization: `Basic ${btoa(`:${process.env.AUTH_PASSWORD}`)}` };
    const legacy = await app.request(path, { headers });
    expect((await legacy.json()).jobs.map((job: { source: string }) => job.source))
      .toEqual(["backup", "backup-app-state", "backup-offsite"]);
    const response = await app.request(path + "?history=1", { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await response.json()).jobs.map((job: { source: string }) => job.source))
      .toEqual(["backup", "backup-app-state", "backup-offsite", "backup-history"]);
  } finally {
    if (previous === undefined) delete process.env.AUTH_PASSWORD;
    else process.env.AUTH_PASSWORD = previous;
  }
});

test("last success excludes skips, unfinished runs and sensitive metadata", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  const config = await loadConfig();
  config.backup = { r2: { enabled: true, bucket: "private-bucket", account_id: "example" } };
  const destination = join(tmpdir(), "unused-backup-destination");
  upsertSyncSourcePatch("backup", { enabled: true, interval: "1h", settings: { destination, keep_count: 3 } }, db);
  upsertSyncSourcePatch("backup-app-state", { enabled: true, interval: "30m", settings: { destination } }, db);
  upsertSyncSourcePatch("backup-offsite", { enabled: true, interval: "6h" }, db);

  upsertSyncSourcePatch("backup-history", { enabled: true }, db);
  const at = new Date(Date.now() - 90 * 60_000).toISOString().slice(0, 19);
  const finished = at.replace("T", " ");
  db.prepare(`
    INSERT INTO sync_log (source, finished_at, success, skipped, error, metadata) VALUES
      ('backup', ?, 1, 0, NULL, '{"sizeMB":12,"backupPath":"private-path"}'),
      ('backup-app-state', ?, 1, 0, NULL, NULL),
      ('backup-offsite', ?, 1, 0, NULL, '{"sizeBytes":500,"key":"private-key"}'),
      ('backup-offsite', ?, 0, 0, 'private-error', NULL),
      ('backup-offsite', datetime('now'), 1, 1, NULL, '{"sizeBytes":900,"skipReason":"Network is metered (expensive)"}'),
      ('backup-offsite', NULL, NULL, 0, NULL, NULL)
  `).run(finished, finished, finished, finished);
  db.exec("PRAGMA query_only = ON");

  const healthy = { failure: null, skip: null, overdueSince: null };
  expect(getBackupStatus(db, config, true)).toEqual({
    mediaR2Enabled: false,
    jobs: [
      { source: "backup", state: "recent", interval: "1h", keepCount: 3,
        lastSuccess: { at: at + ".000Z", sizeBytes: 12 * 1024 * 1024 }, ...healthy },
      { source: "backup-app-state", state: "overdue", interval: "30m", keepCount: 24,
        lastSuccess: { at: at + ".000Z", sizeBytes: null }, failure: null, skip: null,
        overdueSince: new Date(Date.parse(at + "Z") + 60 * 60_000).toISOString() },
      { source: "backup-offsite", state: "failed", interval: "6h", keepCount: 28,
        lastSuccess: { at: at + ".000Z", sizeBytes: 500 }, overdueSince: null,
        failure: { at: at + ".000Z", reason: "private-error" },
        skip: { at: expect.any(String), reason: "Network is metered (expensive)" } },
      { source: "backup-history", state: "pending", interval: "1d", keepCount: null, lastSuccess: null, ...healthy },
    ],
  });
  expect(existsSync(destination)).toBe(false);
});

test("status follows current settings without losing history or confusing media and database R2", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  const config = await loadConfig();
  config.media = { ...config.media, r2: { enabled: true, bucket: "media", account_id: "example" } };
  config.scheduler = { ...config.scheduler, default_interval: "4h" };
  db.exec(`INSERT INTO sync_log (source, finished_at, success, skipped) VALUES
    ('backup', datetime('now'), 1, 0),
    ('backup-app-state', datetime('now'), 1, 1)`);
  upsertSyncSourcePatch("backup-app-state", { enabled: true }, db);
  upsertSyncSourcePatch("backup-offsite", { enabled: true }, db);
  const status = getBackupStatus(db, config, true);
  expect(status.mediaR2Enabled).toBe(true);
  expect(status.jobs.map(job => job.state)).toEqual(["unconfigured", "unconfigured", "r2-off", "r2-off"]);
  expect(status.jobs[0]).toMatchObject({ interval: null, keepCount: null, lastSuccess: { sizeBytes: null } });

  upsertSyncSourcePatch("backup", { enabled: false, settings: { destination: "new" } }, db);
  upsertSyncSourcePatch("backup-app-state", { settings: { destination: "configured" } }, db);
  const [disabled, pending] = getBackupStatus(db, config, true).jobs;
  expect(disabled).toMatchObject({ state: "disabled", lastSuccess: status.jobs[0].lastSuccess });
  expect(pending).toMatchObject({ state: "pending", interval: "4h", lastSuccess: null });
  expect(getBackupStatus(db, config, false).jobs[1]).toMatchObject({ state: "scheduler-off", interval: null });

  upsertSyncSourcePatch("backup", { enabled: true, settings: { keep_count: 0 } }, db);
  expect(getBackupStatus(db, config, true).jobs.map(job => job.state)).toEqual(["invalid", "pending", "r2-off", "r2-off"]);
  upsertSyncSourcePatch("backup", { interval: "61m", settings: { keep_count: 3 } }, db);
  expect(getBackupStatus(db, config, true).jobs[0].interval).toBe("61m");
  upsertSyncSourcePatch("backup", { interval: "invalid", settings: { keep_count: 3 } }, db);
  expect(getBackupStatus(db, config, true).jobs[0]).toMatchObject({ state: "invalid", lastSuccess: status.jobs[0].lastSuccess });
});

test("a job reports its latest failure or skip, and is overdue even if it never succeeded", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  const config = await loadConfig();
  config.backup = { r2: { enabled: true, bucket: "example", account_id: "example" } };
  upsertSyncSourcePatch("backup-history", { enabled: true, interval: "1d" }, db);
  const run = (daysAgo: number, success: number, skipped: number, error: string | null, metadata: string | null = null) => db.prepare(`
    INSERT INTO sync_log (source, started_at, finished_at, success, skipped, error, metadata)
    VALUES ('backup-history', datetime('now', ?1), datetime('now', ?1), ?2, ?3, ?4, ?5)
  `).run(`-${daysAgo} days`, success, skipped, error, metadata);
  const history = () => getBackupStatus(db, config, true).jobs.find(job => job.source === "backup-history");

  // Runs turned away before setup don't count towards the deadline.
  run(9, 1, 1, "Enable [backup.r2] on the host");
  expect(history()).toMatchObject({ state: "pending", overdueSince: null });
  run(1, 0, 0, "Free space is required");
  expect(history()).toMatchObject({ state: "failed", overdueSince: null, failure: { reason: "Free space is required" }, skip: null });
  run(6, 0, 0, "An older failure");
  expect(history()).toMatchObject({ state: "overdue", lastSuccess: null, failure: { reason: "Free space is required" }, skip: null });
  run(0, 1, 1, null, '{"skipReason":"Network is metered (expensive)"}');
  expect(history()).toMatchObject({ state: "overdue", failure: { reason: "Free space is required" }, skip: { reason: "Network is metered (expensive)" } });
  run(0, 1, 0, null);
  expect(history()).toMatchObject({ state: "recent", overdueSince: null, failure: null, skip: null });
});

test("skips after a failure don't hide it, until a backup succeeds", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  const config = await loadConfig();
  config.backup = { r2: { enabled: true, bucket: "example", account_id: "example" } };
  upsertSyncSourcePatch("backup-history", { enabled: true, interval: "1d" }, db);
  const run = (hoursAgo: number, success: number, skipped: number, error: string | null = null) => db.prepare(`
    INSERT INTO sync_log (source, started_at, finished_at, success, skipped, error, metadata)
    VALUES ('backup-history', datetime('now', ?1), datetime('now', ?1), ?2, ?3, ?4, ?5)
  `).run(`-${hoursAgo} hours`, success, skipped, error, skipped ? '{"skipReason":"Network is metered (expensive)"}' : null);
  const history = () => getBackupStatus(db, config, true).jobs.find(job => job.source === "backup-history");
  const failure = { at: expect.any(String), reason: "Free space is required" };
  const skip = { at: expect.any(String), reason: "Network is metered (expensive)" };

  run(40, 1, 0);
  run(30, 0, 0, "Free space is required");
  run(6, 1, 1);
  run(5, 1, 1);
  expect(history()).toMatchObject({ state: "failed", overdueSince: null, failure, skip });

  db.run("UPDATE sync_log SET started_at = datetime(started_at, '-1 day'), finished_at = datetime(finished_at, '-1 day')");
  run(1, 1, 1);
  expect(history()).toMatchObject({ state: "overdue", overdueSince: expect.any(String), failure, skip });

  run(0.5, 1, 0);
  run(0, 1, 1);
  expect(history()).toMatchObject({ state: "recent", overdueSince: null, failure: null, skip });
});

test("interrupted runs don't replace the latest failure or skip, but a backup that finished counts", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  const config = await loadConfig();
  config.backup = { r2: { enabled: true, bucket: "example", account_id: "example" } };
  upsertSyncSourcePatch("backup-history", { enabled: true, interval: "1d" }, db);
  const run = (hoursAgo: number, success: number, skipped: number, error: string | null, metadata: string | null = null) => db.prepare(`
    INSERT INTO sync_log (source, started_at, finished_at, success, skipped, error, metadata)
    VALUES ('backup-history', datetime('now', ?1), datetime('now', ?1), ?2, ?3, ?4, ?5)
  `).run(`-${hoursAgo} hours`, success, skipped, error, metadata);
  const interrupt = () => {
    run(0, 0, 0, "The operation was aborted.", '{"cancelled":true}');
    run(0, 0, 0, "Interrupted by service restart");
    run(0, 1, 1, null, '{"cancelled":true,"skipReason":"Network is metered (expensive)"}');
  };
  const history = () => getBackupStatus(db, config, true).jobs.find(job => job.source === "backup-history");

  run(30, 1, 0, null);
  interrupt();
  expect(history()).toMatchObject({ state: "recent", failure: null, skip: null });
  db.run("DELETE FROM sync_log WHERE id > 1");
  run(20, 0, 0, "Free space is required");
  interrupt();
  expect(history()).toMatchObject({ state: "failed", failure: { reason: "Free space is required" }, skip: null });
  db.run("DELETE FROM sync_log WHERE id > 2");
  run(10, 1, 1, null, '{"skipReason":"Network is metered (expensive)"}');
  interrupt();
  expect(history()).toMatchObject({
    state: "failed", failure: { reason: "Free space is required" }, skip: { reason: "Network is metered (expensive)" },
  });

  run(0, 1, 0, null, '{"cancelled":true,"sizeBytes":500}');
  expect(history()).toMatchObject({ state: "recent", lastSuccess: { sizeBytes: 500 }, failure: null, skip: null });
});
