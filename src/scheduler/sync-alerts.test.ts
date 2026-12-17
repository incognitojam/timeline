import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { initAppStateDb } from "../db/app-state";
import { Database } from "../db/sqlite";
import { completeSyncLog, recordSkippedSync, startSyncLog, SYNC_INTERRUPTED } from "../sync/log";
import { runSyncSource } from "../sync/run";
import type { SyncResult, SyncSource } from "../sync/types";
import { startSyncAlerts } from "./sync-alerts";

const hook = "https://example.com/private-hook";
const source = "discord-dms";
const base = { source, success: true, eventsAdded: 0, eventsUpdated: 0, durationMs: 1 };
const failure = { success: false, error: "private details", metadata: { account: "private" } };
let db: Database;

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
  const stop = startSyncAlerts(db, hook);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await stop?.();
}

beforeEach(() => {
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
  expect(startSyncAlerts(db, undefined)).toBeUndefined();
  expect(startSyncAlerts(db, hook.replace("https:", "http:"))).toBeUndefined();
  expect(startSyncAlerts(db, "bad url")).toBeUndefined();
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
  const stop = startSyncAlerts(db, hook);
  fail();
  await Promise.resolve();
  await Promise.resolve();
  jest.advanceTimersByTime(59_999);
  expect(post).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  expect(post).toHaveBeenCalledTimes(1);
  expect(timeout).toHaveBeenCalledWith(10_000);
  jest.advanceTimersByTime(60_000);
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
