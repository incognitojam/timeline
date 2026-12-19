import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { InboxSourceConfig, ServiceConfig } from "../config";
import { InboxWatcher } from "./watcher";

function makeConfig(
  sources: Record<string, InboxSourceConfig>,
  basePath: string
): ServiceConfig {
  return {
    server: { host: "127.0.0.1", port: 3001 },
    database: { path: ":memory:" },
    scheduler: { enabled: false, default_interval: "1h", stagger: false },
    sync: {},
    inbox: { watch_enabled: true, base_path: basePath, sources },
    media: { path: basePath },
    backup: {},
    llm: { providers: {} },
  };
}

describe("InboxWatcher", () => {
  let tmp: string;
  let watcher: InboxWatcher | null = null;

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "inbox-watcher-test-"));
  });

  afterEach(async () => {
    watcher?.stop();
    watcher = null;
    await rm(tmp, { recursive: true, force: true });
  });

  async function importPhoneInbox() {
    const recording: InboxSourceConfig = { type: "local", local: "recordings", parser: "cube-acr" };
    const config = makeConfig({
      phone: { type: "local", local: tmp, parser: "sms-backup-restore", account: "test", patterns: ["*.xml"] },
      first: recording,
      second: recording,
      disabled: { ...recording, enabled: false },
    }, tmp);
    const resultPath = join(tmp, "result.json");
    const script = `
      import { InboxWatcher } from ${JSON.stringify(join(import.meta.dir, "watcher.ts"))};
      import { cancelJob, listJobs } from ${JSON.stringify(join(import.meta.dir, "../jobs/store.ts"))};
      const watcher = new InboxWatcher(${JSON.stringify(config)});
      const { eventsAdded, errors, latestEvent } = await watcher.runProcessJob("phone");
      const jobs = listJobs({ kind: "inbox-process", status: "queued" });
      await Bun.write(${JSON.stringify(resultPath)}, JSON.stringify({ eventsAdded, errors, latestEvent, queued: jobs.map(j => j.source).sort() }));
      for (const job of jobs) cancelJob(job.id);
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, TIMELINE_DB_PATH: join(tmp, "timeline.db") },
      stderr: "pipe",
    });
    expect({ code: await child.exited, stderr: await new Response(child.stderr).text() }).toMatchObject({ code: 0 });
    return Bun.file(resultPath).json();
  }

  it("queues each enabled recording source only when calls are new", async () => {
    const call = '<call number="+12025550123" contact_name="Alice" date="1700000000000" type="1" duration="10" />';
    await writeFile(join(tmp, "calls-first.xml"), call);
    expect(await importPhoneInbox()).toMatchObject({ eventsAdded: 1, latestEvent: { date: "2023-11-14" }, errors: [], queued: ["first", "second"] });

    await writeFile(join(tmp, "calls-duplicate.xml"), call + "\n");
    expect(await importPhoneInbox()).toEqual({ eventsAdded: 0, errors: [], queued: [] });
  });

  it("leaves recording sources alone when only messages are added", async () => {
    await writeFile(join(tmp, "sms.xml"), '<sms address="+12025550124" contact_name="Alice" date="1700000000000" type="1" body="Hello" />');
    expect(await importPhoneInbox()).toMatchObject({ eventsAdded: 1, latestEvent: { date: "2023-11-14" }, errors: [], queued: [] });
  });

  it("links to the latest newly imported day even if a newer message arrived while queued", async () => {
    const sms = (date: number) => `<sms address="+12025550124" contact_name="(Unknown)" date="${date}" type="1" body="Hello" />`;
    await writeFile(join(tmp, "newer.xml"), sms(1800000000000));
    expect(await importPhoneInbox()).toMatchObject({ eventsAdded: 1 });
    await writeFile(join(tmp, "history.xml"), sms(1700000000000) + sms(1600000000000));
    expect(await importPhoneInbox()).toMatchObject({ eventsAdded: 2, latestEvent: { date: "2023-11-14" } });
  });

  it("throws when a source directory can't be created", async () => {
    // Force mkdir to fail for one source by pointing its directory *under* a
    // regular file, so mkdir(recursive) throws ENOTDIR.
    const blocker = join(tmp, "not-a-dir");
    await writeFile(blocker, "x");
    const badPath = join(blocker, "google");
    const config = makeConfig(
      {
        bad: { type: "local", local: badPath, parser: "noop" },
      },
      tmp
    );

    watcher = new InboxWatcher(config);
    await expect(watcher.start()).rejects.toThrow();
    expect(watcher.getWatchedDirectories()).not.toContain("bad");
  });

  it("cleans up already-watched sources when startup fails", async () => {
    const blocker = join(tmp, "not-a-dir");
    await writeFile(blocker, "x");
    const goodPath = join(tmp, "good");
    const badPath = join(blocker, "google");
    const config = makeConfig(
      {
        good: { type: "local", local: goodPath, parser: "noop" },
        bad: { type: "local", local: badPath, parser: "noop" },
      },
      tmp
    );

    watcher = new InboxWatcher(config);
    await expect(watcher.start()).rejects.toThrow();
    expect(watcher.getWatchedDirectories()).toHaveLength(0);
  });

  it("does not install a watcher when stopped while a watch attempt is in flight", async () => {
    // If stop() lands during stat()/mkdir(), watchSource must not install a
    // fresh FSWatcher into the now-empty map.
    const goodPath = join(tmp, "google");
    const sourceConfig: InboxSourceConfig = { type: "local", local: goodPath, parser: "noop" };
    const config = makeConfig({ google: sourceConfig }, tmp);

    watcher = new InboxWatcher(config);
    await watcher.start();
    expect(watcher.getWatchedDirectories()).toContain("google");

    // Calling watchSource runs it synchronously up to its first await (stat), so
    // the watcher is parked mid-attempt; stop() then runs before it resumes.
    const access = watcher as unknown as {
      watchSource(name: string, cfg: InboxSourceConfig): Promise<boolean>;
    };
    const inFlight = access.watchSource("google", sourceConfig);
    watcher.stop();

    await inFlight;
    expect(watcher.getWatchedDirectories()).toHaveLength(0);
  });
});
