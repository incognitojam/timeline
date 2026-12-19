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

test("backup history excludes skips, unfinished runs and sensitive metadata", async () => {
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
      ('backup-offsite', datetime('now'), 1, 1, NULL, '{"sizeBytes":900}'),
      ('backup-offsite', NULL, NULL, 0, NULL, NULL)
  `).run(finished, finished, finished, finished);
  db.exec("PRAGMA query_only = ON");

  expect(getBackupStatus(db, config, true)).toEqual({
    mediaR2Enabled: false,
    jobs: [
      { source: "backup", state: "recent", interval: "1h", keepCount: 3,
        lastSuccess: { at: at + ".000Z", sizeBytes: 12 * 1024 * 1024 } },
      { source: "backup-app-state", state: "overdue", interval: "30m", keepCount: 24,
        lastSuccess: { at: at + ".000Z", sizeBytes: null } },
      { source: "backup-offsite", state: "failed", interval: "6h", keepCount: 28,
        lastSuccess: { at: at + ".000Z", sizeBytes: 500 } },
      { source: "backup-history", state: "pending", interval: "1d", keepCount: null, lastSuccess: null },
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
