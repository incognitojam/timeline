import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { loadConfig, type ServiceConfig } from "../config";
import { initAppStateDb, setSyncState } from "../db/app-state";
import { Database } from "../db/sqlite";
import { BACKUP_SOURCES } from "../shared/backup-status";
import { SYNC_SOURCES } from "../sync/sources";
import { SYNC_INTERRUPTED } from "../shared/sync-outcome";
import { completeSyncLog, recordSkippedSync, startSyncLog } from "../sync/log";
import { runSyncSource } from "../sync/run";
import type { SyncResult, SyncSource } from "../sync/types";
import { startSyncAlerts } from "./sync-alerts";

const hook = "https://example.com/private-hook";
const source = "discord-dms";
const base = { source, success: true, eventsAdded: 0, eventsUpdated: 0, durationMs: 1 };
const failure = { success: false, error: "private details", metadata: { account: "private" } };
let db: Database;
let config: ServiceConfig;

function schedule(name: string) {
  db.run("INSERT INTO sync_sources (source) VALUES (?)", [name]);
  db.run("INSERT INTO scheduler_state (source, interval_ms) VALUES (?, 60000)", [name]);
}

function job(name = source, trigger = "scheduler") {
  return Number(db.run("INSERT INTO jobs (kind, source, trigger) VALUES ('sync', ?, ?)", [name, trigger]).lastInsertRowid);
}

function log(result: Partial<SyncResult>, jobId: number | null = job(result.source)) {
  const row = { ...base, ...result };
  completeSyncLog(db, startSyncLog(db, row.source, jobId), row);
}

function fail(name = source, times = 3) {
  for (let i = 0; i < times; i++) log({ ...failure, source: name });
}

async function check() {
  const stop = startSyncAlerts(db, async () => config, hook);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await stop?.();
}

beforeEach(async () => {
  config = await loadConfig();
  config.backup = { r2: { enabled: true, bucket: "example", account_id: "example" } };
  db = new Database(":memory:");
  initAppStateDb(db);
  schedule(source);
});

afterEach(() => {
  jest.useRealTimers();
  db.close();
});

test("only enabled scheduled syncs alert, in one private batch, and recover once across restarts", async () => {
  using post = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  for (const name of ["spotify", "backup", "backup-app-state", "unregistered"]) {
    schedule(name);
    fail(name);
  }
  db.run("UPDATE sync_sources SET enabled = 0 WHERE source = 'backup'");
  db.run("UPDATE scheduler_state SET enabled = 0 WHERE source = 'backup-app-state'");
  fail("github");
  log({});
  fail(source, 2);
  log({ success: false, error: SYNC_INTERRUPTED });
  const inbox = Number(db.run("INSERT INTO jobs (kind) VALUES ('inbox-process')").lastInsertRowid);
  log(failure, inbox);
  log(failure, null);
  startSyncLog(db, source, job());
  for (let i = 0; i < 4; i++) recordSkippedSync(db, job(), { ...base, skipped: true }, true);
  await check();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][1]).toMatchObject({
    method: "POST", redirect: "error",
    headers: { "User-Agent": "Timeline/1.0", "Content-Type": "application/json" },
  });
  const body = (index: number) => JSON.parse(String(post.mock.calls[index][1]?.body));
  expect(body(0)).toEqual({ event: "timeline.sync_health", changes: [{ source: "spotify", state: "failing", failures: 3 }] });

  log(failure, job(source, "manual"));
  log({ source: "spotify" });
  await check();
  expect(body(1)).toEqual({ event: "timeline.sync_health", changes: [
    { source, state: "failing", failures: 3 },
    { source: "spotify", state: "recovered", failures: 0 },
  ] });
  fail();
  log({}, inbox);
  log({}, null);
  log({ metadata: { cancelled: true, requests: 1 } });
  log({ metadata: { stoppedReason: "aborted" } });
  await check();
  db.run("UPDATE sync_sources SET enabled = 0 WHERE source = ?", [source]);
  await check();
  db.run("UPDATE sync_sources SET enabled = 1 WHERE source = ?", [source]);
  await check();
  expect(post).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 2; i++) recordSkippedSync(db, job(), { ...base, skipped: true, metadata: { requests: 1 } }, true);
  await check();
  await check();
  expect(post).toHaveBeenCalledTimes(3);
  expect(body(2).changes).toEqual([{ source, state: "recovered", failures: 0 }]);
});

test("an unavailable webhook retries without leaking details or acknowledging undelivered changes", async () => {
  using errors = spyOn(console, "error").mockImplementation(() => {});
  using post = spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error(hook))
    .mockResolvedValueOnce(new Response("private response", { status: 503 }))
    .mockResolvedValueOnce(new Response());
  fail();
  expect(startSyncAlerts(db, async () => config, undefined)).toBeUndefined();
  expect(startSyncAlerts(db, async () => config, hook.replace("https:", "http:"))).toBeUndefined();
  expect(startSyncAlerts(db, async () => config, "bad url")).toBeUndefined();
  expect(post).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) await check();
  expect(post).toHaveBeenCalledTimes(3);
  expect(errors).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(errors.mock.calls)).not.toContain("private");
});

test("a failed recovery delivery stays pending even if another incident starts", async () => {
  using errors = spyOn(console, "error").mockImplementation(() => {});
  using post = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response());
  fail();
  await check();
  log({});
  await check();
  fail(source, 4);
  await check();
  await check();
  expect(errors).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(post.mock.calls[2][1]?.body)).changes).toEqual([
    { source, state: "recovered", failures: 0 },
    { source, state: "failing", failures: 4 },
  ]);
});

test("checks every minute, skips overlapping sends and cancels in-flight delivery on stop", async () => {
  jest.useFakeTimers();
  // Simulate transport that lasts longer than a tick, even with a timeout.
  using timeout = spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
  using post = spyOn(globalThis, "fetch").mockImplementation(((_input, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
  })) as typeof fetch);
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const stop = startSyncAlerts(db, async () => config, hook);
  await settle();
  fail();
  jest.advanceTimersByTime(59_999);
  await settle();
  expect(post).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  await settle();
  expect(post).toHaveBeenCalledTimes(1);
  expect(timeout).toHaveBeenCalledWith(10_000);
  jest.advanceTimersByTime(60_000);
  await settle();
  expect(post).toHaveBeenCalledTimes(1);
  await stop?.();
  expect(post.mock.calls[0][1]?.signal?.aborted).toBe(true);
  jest.advanceTimersByTime(60_000);
  expect(post).toHaveBeenCalledTimes(1);
});

test("thrown errors close the log, while aborted exceptions and partial results do not change health", async () => {
  using post = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const controller = new AbortController();
  const run = (sync: SyncSource["sync"]) => runSyncSource({
    appDb: db, config: { sources: {} }, signal: controller.signal, scheduled: true, jobId: job(), intervalMs: 60_000,
    source: { name: source, description: "Example", enabled: true, canSync: async () => null, sync },
  });
  const error = new Error("private details");
  fail(source, 2);
  await expect(run(async () => { throw error; })).rejects.toBe(error);
  expect(db.query("SELECT finished_at, success, error FROM sync_log WHERE id = 3").get()).toEqual({
    finished_at: expect.any(String), success: 0, error: "Sync source threw an exception",
  });
  await check();
  expect(post).toHaveBeenCalledTimes(1);
  await run(async () => {
    controller.abort();
    return { ...base, eventsAdded: 1 };
  });
  await expect(run(async () => { throw error; })).rejects.toBe(error);
  await check();
  expect(post).toHaveBeenCalledTimes(1);
  expect(db.query("SELECT events_added, metadata FROM sync_log WHERE id >= 4 ORDER BY id").all()).toEqual([
    { events_added: 1, metadata: '{"cancelled":true}' },
    { events_added: 0, metadata: '{"cancelled":true}' },
  ]);
});

const backup = "backup-history";
const wifi = { guard: "network", skipReason: 'Wi-Fi network "Example Phone" matches blocked pattern "Phone"' };

/** Log a backup run that finished `daysAgo`, from a job that started `startedDaysAgo`. */
function backupRun(daysAgo: number, result: Partial<SyncResult>, startedDaysAgo = daysAgo) {
  const jobId = job(backup);
  if (result.skipped) recordSkippedSync(db, jobId, { ...base, source: backup, ...result }, true);
  else log({ source: backup, ...result }, jobId);
  db.run("UPDATE jobs SET started_at = datetime('now', ?) WHERE id = ?", [`-${startedDaysAgo} days`, jobId]);
  db.run("UPDATE sync_log SET started_at = datetime('now', ?1), finished_at = datetime('now', ?1) WHERE job_id = ?2", [`-${daysAgo} days`, jobId]);
}
const skipped = { skipped: true, metadata: wifi };

function scheduleBackup() {
  schedule(backup);
  db.run("UPDATE sync_sources SET updated_at = datetime('now', '-90 days')");
}

test("an overdue backup alerts once, even if every run was skipped, and clears on success", async () => {
  using post = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const changes = () => post.mock.calls.flatMap(call => JSON.parse(String(call[1]?.body)).changes);
  scheduleBackup();
  backupRun(3.1, {});
  backupRun(2, skipped);
  await check();
  expect(post).not.toHaveBeenCalled();

  backupRun(0.9, skipped);
  await check();
  backupRun(0, skipped);
  fail(backup);
  await check();
  expect(changes()).toEqual([{ source: backup, state: "overdue", failures: 0 }]);
  expect(JSON.stringify(post.mock.calls)).not.toContain("Example Phone");

  // A backup that finished while the service was stopping is complete.
  log({ source: backup, metadata: { cancelled: true } });
  await check();
  await check();
  expect(changes().slice(1)).toEqual([{ source: backup, state: "recovered", failures: 0 }]);
});

test("a backup gets a chance to run after sleep, downtime or a settings change", async () => {
  using post = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  scheduleBackup();
  backupRun(8, {});
  await check();
  // The run in progress when the host went to sleep fails on waking, then a restart interrupts the next.
  backupRun(7, skipped);
  backupRun(0, { success: false, error: "Upload failed" }, 6.5);
  backupRun(0, { success: false, error: SYNC_INTERRUPTED });
  await check();
  expect(post).not.toHaveBeenCalled();

  db.run("DELETE FROM sync_log WHERE id > 1");
  backupRun(0, skipped);
  await check();
  expect(post).not.toHaveBeenCalled();

  db.run("DELETE FROM sync_log WHERE id > 1");
  backupRun(5, skipped);
  backupRun(4, skipped);
  db.run("UPDATE sync_sources SET enabled = 0 WHERE source = ?", [backup]);
  await check();
  db.run("UPDATE sync_sources SET enabled = 1, updated_at = datetime('now', '-1 minute') WHERE source = ?", [backup]);
  await check();
  expect(post).not.toHaveBeenCalled();
  backupRun(0, skipped);
  await check();
  expect(post).toHaveBeenCalledTimes(1);
});

test("runs turned away before a backup was set up never make it overdue", async () => {
  using post = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  scheduleBackup();
  const missing = SYNC_SOURCES.filter(s => BACKUP_SOURCES.some(name => name === s.name)).map(s => s.canSync({}));
  const reasons = await Promise.all(missing);
  expect(reasons).toHaveLength(BACKUP_SOURCES.length);
  for (const reason of reasons) {
    if (!reason) throw new Error("Expected each backup to need setting up");
    for (const daysAgo of [6, 5, 1, 0]) backupRun(daysAgo, { skipped: true, error: reason });
  }
  config.backup = {};
  await check();
  config.backup = { r2: { enabled: true, bucket: "example", account_id: "example" } };
  await check();
  backupRun(9, {});
  await check();
  expect(post).not.toHaveBeenCalled();

  backupRun(0.5, { skipped: true, error: "Cannot create backup directory: /example" });
  backupRun(0, { skipped: true, error: "Cannot create backup directory: /example" });
  await check();
  expect(post).toHaveBeenCalledTimes(1);
});

test("a failure alert saved by an earlier version doesn't hide an overdue backup, and both clear together", async () => {
  using post = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const changes = () => post.mock.calls.flatMap(call => JSON.parse(String(call[1]?.body)).changes);
  scheduleBackup();
  backupRun(9, {});
  for (const daysAgo of [8, 7, 6]) backupRun(daysAgo, { success: false, error: "Free space is required" });
  setSyncState(db, "scheduler:sync-alerts", { [backup]: 4 });
  backupRun(1, { skipped: true, metadata: { guard: "network", skipReason: "Wi-Fi SSID could not be determined" } });
  await check();
  await check();
  expect(changes()).toEqual([{ source: backup, state: "overdue", failures: 0 }]);
  log({ source: backup });
  await check();
  await check();
  expect(changes().slice(1)).toEqual([{ source: backup, state: "recovered", failures: 0 }]);
});

test("phone skips neither mask failures nor recover alerts, and alert once after a day", async () => {
  using post = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const name = "google-messages";
  schedule(name);
  const quiet = () => log({ source: name, skipped: true, metadata: { skipReason: "Phone not responding" } });
  const states = () => post.mock.calls.map(call => JSON.parse(String(call[1]?.body)).changes[0].state);
  log({ source: name });
  quiet();
  await check();
  expect(states()).toEqual([]);
  db.run("UPDATE sync_log SET started_at = datetime('now','-24 hours'), finished_at = datetime('now','-24 hours') WHERE source = ? AND skipped = 0", [name]);
  await check();
  quiet();
  await check();
  expect(states()).toEqual(["overdue"]);
  log({ source: name });
  await check();
  fail(name, 2);
  quiet();
  fail(name, 1);
  await check();
  quiet();
  await check();
  expect(states()).toEqual(["overdue", "recovered", "failing"]);
  log({ source: name });
  await check();
  expect(states()).toEqual(["overdue", "recovered", "failing", "recovered"]);
});
