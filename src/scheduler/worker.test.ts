import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { InboxSourceConfig, ServiceConfig } from "../config";
import { getAppStateDb } from "../db/app-state";
import { INBOX_SOURCES_IMPORTED_KEY } from "../inbox/sources-store";
import { enqueueJob } from "../jobs/store";
import { workerTestHooks } from "./worker";

function makeConfig(workDir: string, sources: Record<string, InboxSourceConfig>, scheduler = true): ServiceConfig {
  return {
    server: { host: "127.0.0.1", port: 3001 },
    database: { path: join(workDir, "timeline.db") },
    scheduler: { enabled: scheduler, default_interval: "1h", stagger: false },
    sync: {
      backup: {
        enabled: true,
        interval: "1h",
        destination: join(workDir, "backups"),
      },
    },
    inbox: {
      watch_enabled: true,
      base_path: workDir,
      sources,
    },
    media: { path: join(workDir, "media") },
    backup: {},
    llm: { providers: {} },
  };
}

/** The worker reads its sources from app-state.db once they have been copied there. */
function storeSources(sources: Record<string, InboxSourceConfig>) {
  const db = getAppStateDb();
  db.run("INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, '\"test\"')", [INBOX_SOURCES_IMPORTED_KEY]);
  for (const [name, source] of Object.entries(sources)) {
    db.run("INSERT OR REPLACE INTO inbox_sources (name, config) VALUES (?, ?)", [name, JSON.stringify(source)]);
  }
}

async function waitFor<T>(read: () => T | null | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(50);
  }
}

describe("scheduler worker component startup", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "scheduler-worker-test-"));
  });

  afterEach(async () => {
    await workerTestHooks.stopComponents(1000);
    const db = getAppStateDb();
    for (const name of ["bad", "worker-sms", "worker-broken"]) {
      db.run("DELETE FROM inbox_sources WHERE name = ?", [name]);
      db.run("DELETE FROM processed_files WHERE source = ?", [name]);
      db.run("DELETE FROM jobs WHERE source = ?", [name]);
    }
    await rm(tmp, { recursive: true, force: true });
  });

  test("cleans up the scheduler if watcher startup fails", async () => {
    const blocker = join(tmp, "not-a-dir");
    await writeFile(blocker, "x");
    const sources: Record<string, InboxSourceConfig> = { bad: { type: "local", local: join(blocker, "inbox"), parser: "noop" } };
    storeSources(sources);

    await expect(
      workerTestHooks.startComponents(makeConfig(tmp, sources), false)
    ).rejects.toThrow();

    expect(workerTestHooks.getComponentState()).toEqual({
      schedulerRunning: false,
      watcherRunning: false,
      runnerRunning: false,
      googleMessagesLiveRunning: false,
    });
  });

  test("a source added at runtime is watched and imports the files already in its folder", async () => {
    storeSources({});
    await workerTestHooks.startComponents(makeConfig(tmp, {}, false), false);
    expect(workerTestHooks.getWatchedSources()).toEqual([]);

    const folder = join(tmp, "sms");
    await mkdir(folder);
    await writeFile(join(folder, "sms-1.xml"), '<sms address="+12025550124" contact_name="Sam" date="1700000000000" type="1" body="Hi" />');
    storeSources({
      "worker-sms": { type: "local", local: folder, parser: "sms-backup-restore", account: "+447700900321", patterns: ["*.xml"] },
    });
    await workerTestHooks.reloadInboxSources();
    expect(workerTestHooks.getWatchedSources()).toEqual(["worker-sms"]);

    const db = getAppStateDb();
    const job = await waitFor(() => db.query<{ status: string; error: string | null }, []>(
      "SELECT status, error FROM jobs WHERE kind = 'inbox-process' AND source = 'worker-sms' AND status IN ('succeeded', 'failed')",
    ).get());
    expect(job).toEqual({ status: "succeeded", error: null });
    expect(db.query("SELECT COUNT(*) AS count FROM processed_files WHERE source = 'worker-sms'").get()).toEqual({ count: 1 });
  });

  test("a job queued before its source was turned off leaves the folder alone", async () => {
    const folder = join(tmp, "sms");
    await mkdir(folder);
    const file = join(folder, "sms-1.xml");
    await writeFile(file, '<sms address="+12025550124" contact_name="Sam" date="1700000000000" type="1" body="Hi" />');
    storeSources({
      "worker-sms": { type: "local", local: folder, parser: "sms-backup-restore", account: "+447700900321", patterns: ["*.xml"], enabled: false },
    });
    enqueueJob({ kind: "inbox-process", source: "worker-sms", dedupeKey: "inbox-process:worker-sms", trigger: "upload" });
    await workerTestHooks.startComponents(makeConfig(tmp, {}, false), false);

    const db = getAppStateDb();
    const job = await waitFor(() => db.query<{ status: string }, []>(
      "SELECT status FROM jobs WHERE kind = 'inbox-process' AND source = 'worker-sms' AND status IN ('succeeded', 'failed')",
    ).get());
    expect(job).toEqual({ status: "succeeded" });
    expect(await Bun.file(file).exists()).toBe(true);
    expect(db.query("SELECT COUNT(*) AS count FROM processed_files WHERE source = 'worker-sms'").get()).toEqual({ count: 0 });
  });

  test("a reload that can't start keeps the previous watcher", async () => {
    const good = { type: "local" as const, local: join(tmp, "good"), parser: "noop" };
    storeSources({ "worker-sms": good });
    await workerTestHooks.startComponents(makeConfig(tmp, {}, false), false);
    expect(workerTestHooks.getWatchedSources()).toEqual(["worker-sms"]);

    const blocker = join(tmp, "not-a-dir");
    await writeFile(blocker, "x");
    storeSources({ "worker-broken": { type: "local", local: join(blocker, "inbox"), parser: "noop" } });
    await expect(workerTestHooks.reloadInboxSources()).rejects.toThrow();
    expect(workerTestHooks.getWatchedSources()).toEqual(["worker-sms"]);
  });
});
