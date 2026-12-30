import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { LocalWorkGate } from "../../jobs/local-work";
import { claimNextJob, enqueueJob, getJob, listJobs } from "../../jobs/store";
import { upsertSyncSourcePatch } from "../../sync/config";
import { getSchedulerSourceStatuses } from "../../api/status";
import { sourceFreshness } from "../../mcp/freshness";
import { GoogleMessagesLive, LIVE_STATE_KEY, liveAuthStatus, liveSyncMetadata, readLiveStatus } from "./live";
import { EVENT_SOURCE } from "./parser";
import { googleMessagesRefresh, googleMessagesSyncSource, type GoogleMessagesSyncState } from "./sync";

/**
 * A stand-in for `timeline-gmessages`, run by the test's own Bun. `fake.json`
 * in its working directory says how to behave. Every start and end is logged
 * to sessions.log, with OVERLAP when another one was already running; serve
 * prints, verbatim, the lines of any file dropped into inject/.
 */
const FAKE_SIDECAR = String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const mode = process.argv[2];
const fake = JSON.parse(fs.readFileSync("fake.json", "utf8"));
const log = (line) => fs.appendFileSync("sessions.log", Date.now() + " " + line + "\n");
// A killed fake leaves its marker behind; only a live holder is an overlap.
const holder = fs.existsSync("active.lock") ? Number(fs.readFileSync("active.lock", "utf8")) : 0;
let alive = false;
try { alive = holder > 0 && process.kill(holder, 0); } catch {}
if (alive) log("OVERLAP");
fs.writeFileSync("active.lock", String(process.pid));
const held = true;
log("start " + mode + " " + process.pid);
const finish = (code, how) => {
  log("end " + mode + " " + how);
  if (held) fs.rmSync("active.lock", { force: true });
  process.exit(code);
};
process.on("SIGINT", () => finish(0, "SIGINT"));
process.on("SIGTERM", () => finish(143, "SIGTERM"));
const write = (value) => process.stdout.write(JSON.stringify(value) + "\n");
// Records with "__MEDIA__" in a path get a file there, as a download would.
const records = (list, mediaDir) => list.map((record) => {
  const text = JSON.stringify(record).split("__MEDIA__").join(mediaDir);
  const value = JSON.parse(text);
  for (const media of value.media ?? []) if (media.path) fs.writeFileSync(media.path, "jpeg bytes");
  return value;
});

if (mode === "dump") {
  let input = "";
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () => {
    fs.writeFileSync("dump-stdin.json", input);
    const args = process.argv.slice(3);
    const mediaDir = args[args.indexOf("-media") + 1];
    setTimeout(() => {
      for (const record of records(fake.passRecords ?? [], mediaDir)) write(record);
      finish(0, "done");
    }, fake.dumpDelayMs ?? 0);
  });
} else if (mode === "serve") {
  if (fake.connect === "fail") {
    process.stderr.write("Jan  1 00:00:00 FTL Command failed error=\"session unusable (is the phone online?)\"\n");
    finish(1, "failed");
  }
  if (fake.connect === "repair") {
    write({ status: "repair_needed" });
    finish(3, "repair");
  }
  setTimeout(() => write({ status: "connected" }), fake.connectDelayMs ?? 0);
  const passes = new Map();
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    fs.appendFileSync("commands.log", line + "\n");
    const command = JSON.parse(line);
    if (command.op === "cancel") {
      const timer = passes.get(command.id);
      if (timer) {
        clearTimeout(timer);
        passes.delete(command.id);
        write({ pass: command.id, error: "context canceled" });
      }
      return;
    }
    passes.set(command.id, setTimeout(() => {
      passes.delete(command.id);
      for (const record of records(fake.passRecords ?? [], command.media)) write({ pass: command.id, record });
      if (Number(command.id) <= fake.quietPasses) write({ pass: command.id, error: "timeout", phone_unresponsive: true });
      else write({ pass: command.id, done: true });
    }, fake.passDelayMs ?? 0));
  }).on("close", () => finish(0, "stdin closed"));
  fs.mkdirSync("inject", { recursive: true });
  setInterval(() => {
    for (const name of fs.readdirSync("inject").filter((name) => !name.startsWith(".")).sort()) {
      const path = "inject/" + name;
      const content = fs.readFileSync(path, "utf8");
      fs.rmSync(path);
      for (const line of content.split("\n")) {
        if (line.startsWith("EXIT ")) finish(Number(line.slice(5)), "exit");
        else if (line !== "") process.stdout.write(line + "\n");
      }
    }
  }, 10);
}
`;

const NUMBERS: Record<string, string> = { c1: "+447700900001", c2: "+447700900002" };
const conversation = (id: string) => ({
  kind: "conversation",
  id,
  folder: "INBOX",
  is_group: false,
  type: "SMS",
  participants: [
    { participant_id: "1", number: "+447700900000", is_me: true, visible: true },
    { participant_id: "2", number: NUMBERS[id], name: "Alice", is_me: false, visible: true },
  ],
});
const message = (id: string, conversationId: string, extra: Record<string, unknown> = {}) => ({
  kind: "message",
  id,
  conversation_id: conversationId,
  timestamp_ms: Date.UTC(2026, 10, 28, 12),
  direction: "incoming",
  message_type: "sms",
  sender_participant_id: "2",
  text: "hello",
  ...extra,
});

interface Fake {
  connect?: "ok" | "fail" | "repair";
  connectDelayMs?: number;
  quietPasses?: number;
  passRecords?: unknown[];
  passDelayMs?: number;
  dumpDelayMs?: number;
}

const RESTART = { initial: 80, max: 320 };

async function waitFor<T>(what: string, check: () => T | undefined | null | false): Promise<T> {
  for (;;) {
    const value = check();
    if (value) return value;
    await Bun.sleep(10);
  }
}

describe("google-messages live listener", () => {
  let dir: string;
  let binary: string;
  let gate: LocalWorkGate;
  let catchUps: string[];
  let catchUpTimes: number[];
  /** What the fake catch-up request answers: whether it queued a new pass. */
  let catchUpQueues: boolean;
  let live: GoogleMessagesLive | null;
  let injected = 0;
  let priorMediaPath: string | undefined;

  const setFake = (fake: Fake) => writeFileSync(join(dir, "fake.json"), JSON.stringify(fake));
  const settings = (live: boolean) => ({ account: "Owner", binary, state_dir: dir, live });
  const configure = (liveOn: boolean, enabled = true) => upsertSyncSourcePatch(EVENT_SOURCE, { enabled, settings: settings(liveOn) });
  const options = () => ({ verbose: false, config: { sources: { [EVENT_SOURCE]: settings(true) } } });
  const sessions = () => (existsSync(join(dir, "sessions.log")) ? readFileSync(join(dir, "sessions.log"), "utf8").trim().split("\n") : []);
  const starts = (mode: string) => sessions().filter((line) => line.includes(` start ${mode} `));
  const commands = () =>
    existsSync(join(dir, "commands.log"))
      ? readFileSync(join(dir, "commands.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  const inject = (...lines: unknown[]) => {
    mkdirSync(join(dir, "inject"), { recursive: true });
    const name = `${String(++injected).padStart(4, "0")}.jsonl`;
    writeFileSync(join(dir, "inject", `.${name}`), lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));
    // Renamed into place so the fake never reads a half-written file.
    renameSync(join(dir, "inject", `.${name}`), join(dir, "inject", name));
  };
  const push = (...records: unknown[]) => inject(...records.map((record) => ({ push: record })));
  const storedIds = () => {
    const db = getDb();
    try {
      return (db.query("SELECT source_id FROM events WHERE source = ? ORDER BY source_id").all(EVENT_SOURCE) as { source_id: string }[]).map((row) => row.source_id);
    } finally {
      db.close();
    }
  };
  const cursors = () => getSyncState<GoogleMessagesSyncState>(getAppStateDb(), EVENT_SOURCE)?.conversations;
  const startLive = (overrides: Partial<ConstructorParameters<typeof GoogleMessagesLive>[0]> = {}) => {
    live = new GoogleMessagesLive({
      localWork: gate,
      restartDelayMs: RESTART,
      healthyAfterMs: 60_000,
      reconcileEveryMs: 60_000,
      batchMs: 20,
      stopTimeoutMs: 5_000,
      requestCatchUp: (reason, notBefore) => {
        catchUps.push(reason);
        catchUpTimes.push(notBefore.getTime());
        return catchUpQueues;
      },
      ...overrides,
    });
    live.start();
    return live;
  };
  const connected = () => waitFor("serve to connect", () => catchUps.includes("connected"));
  const queued = () => listJobs({ source: EVENT_SOURCE, kind: "sync", status: "queued" });

  beforeEach(() => {
    dir = join(tmpdir(), `gmessages-live-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "fake-sidecar.cjs"), FAKE_SIDECAR);
    binary = join(dir, "fake-gmessages");
    writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake-sidecar.cjs")}" "$@"\n`);
    chmodSync(binary, 0o755);
    writeFileSync(join(dir, "session.json"), "{}");
    setFake({ connect: "ok" });
    gate = new LocalWorkGate();
    catchUps = [];
    catchUpTimes = [];
    catchUpQueues = true;
    live = null;
    const db = getDb();
    initDb(db);
    db.prepare("DELETE FROM events WHERE source = ?").run(EVENT_SOURCE);
    db.close();
    const appDb = getAppStateDb();
    deleteSyncState(appDb, EVENT_SOURCE);
    deleteSyncState(appDb, LIVE_STATE_KEY);
    appDb.prepare("DELETE FROM jobs WHERE source = ?").run(EVENT_SOURCE);
    priorMediaPath = process.env.TIMELINE_MEDIA_PATH;
    mkdirSync(join(dir, "media-root"));
    process.env.TIMELINE_MEDIA_PATH = join(dir, "media-root");
  });

  afterEach(async () => {
    chmodSync(dir, 0o700);
    await live?.stop();
    getAppStateDb().prepare("DELETE FROM sync_sources WHERE source = ?").run(EVENT_SOURCE);
    if (priorMediaPath === undefined) delete process.env.TIMELINE_MEDIA_PATH;
    else process.env.TIMELINE_MEDIA_PATH = priorMediaPath;
    expect(sessions().filter((line) => line.includes("OVERLAP"))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("with live off, connects nothing and syncs with dump as before", async () => {
    configure(false);
    setFake({ passRecords: [conversation("c1"), message("m1", "c1"), { kind: "conversation_done", id: "c1", messages: 1 }] });
    await startLive().reconcile();
    const result = await googleMessagesSyncSource.sync(options());
    expect(result.success).toBe(true);
    expect(sessions().map((line) => line.split(" ").slice(1, 3).join(" "))).toEqual(["start dump", "end dump"]);
    expect(storedIds()).toEqual(["m1"]);
    expect(catchUps).toEqual([]);
  });

  it("stores each pushed message once and never moves a cursor", async () => {
    configure(true);
    setSyncState(getAppStateDb(), EVENT_SOURCE, { conversations: { c1: 1_000 } });
    startLive();
    await connected();
    push(conversation("c1"), message("m1", "c1"));
    // The phone re-sends a message as it is delivered and read.
    push(conversation("c1"), message("m1", "c1", { status: "INCOMING_DISPLAYED" }), message("m2", "c1"));
    await waitFor("both pushes", () => storedIds().length === 2);
    await live?.idle();
    expect(storedIds()).toEqual(["m1", "m2"]);
    expect(cursors()).toEqual({ c1: 1_000 });
    const db = getDb();
    const batches = db.query("SELECT DISTINCT import_batch FROM events WHERE source = ?").all(EVENT_SOURCE) as { import_batch: string }[];
    db.close();
    expect(batches.map((row) => row.import_batch)).toEqual([expect.stringMatching(/^google-messages-Owner-live-\d+$/)]);
    expect(starts("dump")).toEqual([]);
  });

  it("restarts serve and stores nothing when a pushed message comes without its conversation", async () => {
    configure(true);
    startLive();
    await connected();
    push(message("m1", "c1"));
    await waitFor("a second serve", () => starts("serve").length === 2);
    await live?.idle();
    expect(storedIds()).toEqual([]);
    // The new serve's first connect asks for a pass to read what was missed.
    await waitFor("its catch-up", () => catchUps.filter((reason) => reason === "connected").length === 2);
  });

  it("holds pushed batches while a serial job has the local-work gate", async () => {
    configure(true);
    startLive();
    await connected();
    let release = () => {};
    const job = gate.run(() => new Promise<void>((resolve) => (release = resolve)));
    push(conversation("c1"), message("m1", "c1"));
    await waitFor("the push to arrive", () => live?.unstoredPushes === 1);
    // Well past the batch delay: the batch is waiting on the gate.
    await Bun.sleep(200);
    expect(storedIds()).toEqual([]);
    release();
    await job;
    await waitFor("the held batch", () => storedIds().length === 1);
  });

  it("runs the periodic sync and a refresh over the held connection", async () => {
    configure(true);
    setFake({ passRecords: [conversation("c1"), message("m1", "c1"), { kind: "conversation_done", id: "c1", messages: 1 }] });
    setSyncState(getAppStateDb(), EVENT_SOURCE, { conversations: { c1: 10 * 3_600_000 } });
    startLive();
    await connected();
    const startedAt = Date.now();
    const result = await googleMessagesSyncSource.sync(options());
    expect(result).toMatchObject({ success: true, eventsAdded: 1 });
    expect(storedIds()).toEqual(["m1"]);
    // The pass completed c1, so its cursor moved to the pass's start.
    expect(cursors()?.c1).toBeGreaterThanOrEqual(startedAt);

    const refresh = await googleMessagesRefresh.run({ account: "Owner", conversationId: "+447700900001", nativeId: "c1" }, options());
    expect(refresh.success).toBe(true);
    const sent = commands();
    expect(sent.map((command) => command.op)).toEqual(["pass", "refresh"]);
    expect(sent[0]).toMatchObject({ id: "1", cursors: { c1: expect.any(Number) }, media: expect.stringContaining("media-staging-") });
    expect(String(sent[0].existing_media)).toEndWith("existing-media.json");
    expect(sent[1]).toMatchObject({ id: "2", conversation: "c1" });
    expect(starts("dump")).toEqual([]);
  });

  it("defers a live pass and refresh, then runs the queued recovery", async () => {
    configure(true);
    setFake({ quietPasses: 2 });
    startLive({ requestCatchUp: undefined });
    const claim = () => claimNextJob({ workerId: "test", leaseMs: 30_000, syncSource: EVENT_SOURCE });
    await waitFor("initial catch-up", () => queued()[0]);
    expect(claim()?.payload).toEqual({ catchUpReason: "connected" });
    const deferred = { success: true, skipped: true, metadata: { skipReason: "Phone not responding" } };
    expect(await googleMessagesSyncSource.sync(options())).toMatchObject(deferred);
    const since = readLiveStatus()?.since;
    expect(readLiveStatus()?.state).toBe("phone_not_responding");
    expect(await googleMessagesRefresh.run({ account: "Owner", conversationId: "c1", nativeId: "c1" }, options())).toMatchObject(deferred);
    expect(readLiveStatus()?.since).toBe(since);
    inject({ status: "phone_responding" });
    const recovery = await waitFor("recovery", claim);
    expect(recovery.payload).toEqual({ catchUpReason: "phone_responding" });
    expect(googleMessagesSyncSource.jobGuard?.(recovery.id, getAppStateDb())).toBeNull();
    expect(await googleMessagesSyncSource.sync({ ...options(), jobId: recovery.id })).toMatchObject({
      success: true, metadata: { catchUpReason: "phone_responding" },
    });
    expect(commands().map(c => c.op)).toEqual(["pass", "refresh", "pass"]);
    expect(readLiveStatus()?.state).toBe("live");
  });

  it("cancels a routed pass when its job is aborted", async () => {
    configure(true);
    setFake({ passDelayMs: 60_000 });
    startLive();
    await connected();
    const controller = new AbortController();
    const running = googleMessagesSyncSource.sync({ ...options(), signal: controller.signal });
    await waitFor("the pass command", () => commands().length === 1);
    controller.abort();
    const result = await running;
    expect(result).toMatchObject({ success: false, error: "context canceled" });
    expect(commands().map((command) => command.op)).toEqual(["pass", "cancel"]);
  });

  it("does not repeat a timed-out session probe in dump", async () => {
    configure(true);
    setFake({ connectDelayMs: 60_000 });
    const listener = startLive({ restartDelayMs: { initial: 60_000, max: 60_000 } });
    await waitFor("serve to start", () => starts("serve").length === 1);
    const result = listener.runPass({ account: "Owner", binary, stateDir: dir }, { cursors: {}, mediaDir: dir }, async () => null);
    inject("EXIT 4");
    expect(await result).toMatchObject({ phoneUnresponsive: true });
    expect(readLiveStatus()?.state).toBe("phone_not_responding");
    expect(starts("dump")).toEqual([]);
  });

  it("runs a pass as dump while serve is down", async () => {
    configure(true);
    setFake({ connect: "fail", passRecords: [] });
    startLive({ restartDelayMs: { initial: 60_000, max: 60_000 } });
    await waitFor("serve to fail", () => live?.servePid === undefined && starts("serve").length === 1);
    expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
    expect(sessions().map((line) => line.split(" ").slice(1, 3).join(" "))).toEqual(["start serve", "end serve", "start dump", "end dump"]);
  });

  it("starts serve only once a running dump has released the session", async () => {
    configure(false);
    setFake({ connect: "ok", dumpDelayMs: 300, passRecords: [] });
    startLive();
    const running = googleMessagesSyncSource.sync(options());
    await waitFor("the dump", () => starts("dump").length === 1);
    configure(true);
    await live?.reconcile();
    expect(starts("serve")).toEqual([]);
    expect((await running).success).toBe(true);
    await connected();
    expect(sessions().map((line) => line.split(" ").slice(1, 3).join(" "))).toEqual(["start dump", "end dump", "start serve"]);
  });

  it("restarts a failing serve with a growing delay", async () => {
    configure(true);
    setFake({ connect: "fail" });
    startLive();
    await waitFor("four starts", () => starts("serve").length >= 4);
    await live?.stop();
    const times = starts("serve").map((line) => Number(line.split(" ")[0]));
    const gaps = times.slice(1).map((time, i) => time - times[i]);
    // 80, 160, 320 ms, less a little for the start of the next process.
    expect(gaps[0]).toBeGreaterThanOrEqual(RESTART.initial - 10);
    expect(gaps[1]).toBeGreaterThanOrEqual(RESTART.initial * 2 - 10);
    expect(gaps[2]).toBeGreaterThanOrEqual(RESTART.max - 10);
  });

  it("stays stopped after the pairing is rejected until a sync succeeds", async () => {
    configure(true);
    setFake({ connect: "repair", passRecords: [] });
    startLive();
    await waitFor("the re-pair mark", () => liveAuthStatus() === "needs-reauth");
    expect(googleMessagesSyncSource.authStatus?.()).toBe("needs-reauth");
    await Bun.sleep(RESTART.max * 2);
    await live?.reconcile();
    expect(starts("serve")).toHaveLength(1);

    // After pairing again, the next sync runs as a dump and clears the mark.
    setFake({ connect: "ok", passRecords: [] });
    expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
    expect(liveAuthStatus()).toBe("connected");
    await connected();
    expect(sessions().map((line) => line.split(" ").slice(1, 3).join(" "))).toEqual(["start serve", "end serve", "start dump", "end dump", "start serve"]);
  });

  it("spaces catch-ups on connect, on reconnect and after a gap", async () => {
    configure(true);
    startLive();
    await connected();
    inject({ status: "reconnecting" }, { status: "connected" }, { status: "catch_up", reason: "reconnected" });
    inject({ status: "catch_up", reason: "gap" });
    await waitFor("both catch-ups", () => catchUps.length === 3);
    expect(catchUps).toEqual(["connected", "reconnected", "gap"]);
    // A flapping connection gets a pass every five minutes, not one per reconnect.
    expect(catchUpTimes[1] - catchUpTimes[0]).toBeGreaterThanOrEqual(5 * 60_000);
    expect(catchUpTimes[2] - catchUpTimes[1]).toBeGreaterThanOrEqual(5 * 60_000);
  });

  it("waits through transport reconnects, then catches up once on phone recovery", async () => {
    configure(true);
    const changes: (string | undefined)[] = [];
    startLive({ requestCatchUp: undefined, onConnectionChange: () => changes.push(readLiveStatus()?.state) });
    await waitFor("initial catch-up", () => queued()[0]);
    const claim = () => claimNextJob({ workerId: "test", leaseMs: 30_000, syncSource: EVENT_SOURCE });
    expect(claim()?.payload).toEqual({ catchUpReason: "connected" });
    inject({ status: "catch_up", reason: "reconnected" });
    const delayed = await waitFor("delayed catch-up", () => queued()[0]);
    expect(claim()).toBeNull();
    inject(
      { status: "catch_up", reason: "gap" },
      { status: "phone_not_responding" },
      { status: "reconnecting" },
      { status: "connected" },
      { status: "catch_up", reason: "reconnected" },
      { status: "catch_up", reason: "gap" },
    );
    await waitFor("transport reconnect", () => changes.length >= 5);
    expect(changes).toEqual([
      "connecting", "live", "phone_not_responding", "reconnecting", "phone_not_responding",
    ]);
    expect(getJob(delayed.id)?.status).toBe("cancelled");
    expect(queued()).toEqual([]);
    inject({ status: "phone_responding" });
    await waitFor("phone recovery", () => readLiveStatus()?.state === "live");
    const recovery = claim();
    expect(recovery?.payload).toEqual({ catchUpReason: "phone_responding" });
    expect(liveSyncMetadata(recovery?.id)).toMatchObject({ catchUpReason: "phone_responding" });
    // The first pass has already left the queue when the paired gap arrives.
    inject({ status: "catch_up", reason: "gap" }, { status: "phone_responding" }, { status: "reconnecting" });
    await waitFor("statuses to drain", () => readLiveStatus()?.state === "reconnecting");
    expect(queued()).toEqual([]);
  });

  it("clears a prior phone stall when a replacement serve completes its own session check", async () => {
    configure(true);
    startLive();
    await connected();
    inject({ status: "phone_not_responding" });
    await waitFor("phone stall", () => readLiveStatus()?.state === "phone_not_responding");
    inject("EXIT 1");
    await waitFor("replacement serve to request a catch-up", () => catchUps.length === 2);
    expect(catchUps).toEqual(["connected", "connected"]);
    expect(readLiveStatus()?.state).toBe("live");
    expect(liveSyncMetadata().phoneUnresponsive).toBeUndefined();
  });

  it("keeps a regular sync queued while the phone stalls and lets it cover recovery", async () => {
    configure(true);
    startLive({ requestCatchUp: undefined });
    await waitFor("initial catch-up", () => queued()[0]);
    const regular = enqueueJob({ kind: "sync", source: EVENT_SOURCE, dedupeKey: `sync:${EVENT_SOURCE}`, trigger: "manual" });
    inject({ status: "phone_not_responding" });
    await waitFor("phone stall", () => readLiveStatus()?.state === "phone_not_responding");
    expect(queued().map((job) => job.id)).toEqual([regular.jobId]);
    inject({ status: "phone_responding" });
    await waitFor("phone recovery", () => readLiveStatus()?.state === "live");
    expect(queued().map((job) => job.id)).toEqual([regular.jobId]);
    expect(getJob(regular.jobId)?.trigger).toBe("manual");
  });

  it("uses a successful safety pass as phone recovery without asking for another", async () => {
    configure(true);
    setFake({ passRecords: [conversation("c1"), { kind: "conversation_done", id: "c1", messages: 0 }] });
    startLive();
    await connected();
    inject({ status: "phone_not_responding" });
    await waitFor("phone stall", () => readLiveStatus()?.state === "phone_not_responding");
    const refresh = await googleMessagesRefresh.run({ account: "Owner", conversationId: "+447700900001", nativeId: "c1" }, options());
    expect(refresh.success).toBe(true);
    expect(readLiveStatus()?.state).toBe("phone_not_responding");
    expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
    expect(readLiveStatus()?.state).toBe("live");
    inject({ status: "phone_responding" }, { status: "catch_up", reason: "gap" }, { status: "reconnecting" });
    await waitFor("statuses to drain", () => readLiveStatus()?.state === "reconnecting");
    expect(catchUps).toEqual(["connected"]);
  });

  it("retains a bounded history of state changes and only known catch-up reasons", async () => {
    configure(true);
    startLive();
    await connected();
    for (let i = 0; i < 8; i++) inject({ status: "reconnecting" }, { status: "connected" }, { status: "connected" });
    inject({ status: "catch_up", reason: "synthetic-unexpected-text" });
    await waitFor("last status", () => catchUps.includes("unknown"));
    const transitions = liveSyncMetadata().connectionTransitions;
    expect(transitions).toHaveLength(12);
    expect(transitions?.map(({ state }) => state)).toEqual(Array(6).fill(["reconnecting", "live"]).flat());
    for (const transition of transitions ?? []) {
      expect(transition).toEqual({ state: expect.any(String), at: new Date(transition.at).toISOString() });
    }
  });

  it("does not push the next catch-up back for a request that joined a queued one", async () => {
    configure(true);
    catchUpQueues = false;
    startLive();
    await connected();
    inject({ status: "connected" }, { status: "catch_up", reason: "reconnected" });
    inject({ status: "catch_up", reason: "gap" });
    await waitFor("both catch-ups", () => catchUps.length === 3);
    expect(Math.max(...catchUpTimes) - Math.min(...catchUpTimes)).toBeLessThan(60_000);
  });

  it("queues the catch-up as an ordinary sync job that never holds back the scheduler's", async () => {
    configure(true);
    startLive({ requestCatchUp: undefined });
    const jobs = () =>
      getAppStateDb().query("SELECT kind, dedupe_key, trigger FROM jobs WHERE source = ? AND status = 'queued'").all(EVENT_SOURCE);
    await waitFor("a queued job", () => jobs().length > 0);
    inject({ status: "catch_up", reason: "gap" }, { status: "reconnecting" });
    await waitFor("statuses to drain", () => readLiveStatus()?.state === "reconnecting");
    // The second request joins the queued one, under a key of its own.
    expect(jobs()).toEqual([{ kind: "sync", dedupe_key: `catch-up:${EVENT_SOURCE}`, trigger: "scheduler" }]);
  });

  it("gives up waiting for serve to connect when the job is aborted", async () => {
    configure(true);
    setFake({ connectDelayMs: 60_000 });
    startLive();
    await waitFor("serve to start", () => starts("serve").length === 1);
    const controller = new AbortController();
    const running = googleMessagesSyncSource.sync({ ...options(), signal: controller.signal });
    await Bun.sleep(100);
    controller.abort();
    expect(await running).toMatchObject({ success: false, error: "The pass was cancelled before serve connected" });
    expect(commands()).toEqual([]);
  });

  it("waits out a state directory it cannot write to, without ending the worker", async () => {
    configure(true);
    chmodSync(dir, 0o500);
    try {
      startLive();
      await waitFor("the failed start", () => readLiveStatus()?.state === "restarting");
      expect(starts("serve")).toEqual([]);
    } finally {
      chmodSync(dir, 0o700);
    }
    await connected();
  });

  it("stores the rest of a batch when one pushed message cannot be stored", async () => {
    configure(true);
    startLive();
    await connected();
    const missing = join(dir, "media-live", "missing.jpg");
    push(
      conversation("c1"),
      message("m1", "c1", { message_type: "mms", text: "", media: [{ media_id: "x", status: "stored", path: missing }] }),
      message("m2", "c1"),
    );
    await waitFor("a restarted serve", () => starts("serve").length === 2);
    await live?.idle();
    // m1's event is stored before its missing file fails it, as from a dump;
    // the next pass attaches the file. m2 is unaffected.
    expect(storedIds()).toEqual(["m1", "m2"]);
  });

  it("drops the re-auth badge once live updates are turned off", async () => {
    configure(true);
    setSyncState(getAppStateDb(), LIVE_STATE_KEY, { repairNeededAt: Date.now() });
    expect(liveAuthStatus()).toBe("needs-reauth");
    configure(false);
    expect(liveAuthStatus()).toBe("connected");
  });

  it("stops serve when live is turned off, and with SIGINT when the worker stops", async () => {
    configure(true);
    startLive();
    await connected();
    configure(false);
    await live?.reconcile();
    expect(sessions().at(-1)).toContain(" end serve SIGINT");
    configure(true);
    await live?.reconcile();
    await waitFor("serve again", () => starts("serve").length === 2);
    await live?.stop();
    expect(sessions().at(-1)).toContain(" end serve SIGINT");
    expect(live?.servePid).toBeUndefined();
  });

  it("records its connection for the status pages and MCP freshness", async () => {
    configure(true);
    expect(readLiveStatus()).toBeNull();
    startLive();
    await connected();
    expect(readLiveStatus()).toMatchObject({ state: "live", lastPushAt: null });
    push(conversation("c1"), message("m1", "c1"));
    await waitFor("the push", () => readLiveStatus()?.lastPushAt);
    inject({ status: "reconnecting" });
    await waitFor("reconnecting", () => readLiveStatus()?.state === "reconnecting");
    inject({ status: "connected" }, { status: "phone_not_responding" });
    await waitFor("phone not responding", () => readLiveStatus()?.state === "phone_not_responding");
    inject({ status: "phone_responding" });
    await waitFor("live again", () => readLiveStatus()?.state === "live");

    expect(sourceFreshness(getAppStateDb(), EVENT_SOURCE)).toMatch(/; live updates: live, last push \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    const statuses = await getSchedulerSourceStatuses();
    expect(statuses.find((status) => status.source === EVENT_SOURCE)?.live).toMatchObject({ state: "live" });
    // A service that died stops writing its heartbeat.
    expect(readLiveStatus(getAppStateDb(), Date.now() + 4 * 60_000)).toBeNull();

    inject("EXIT 1");
    await waitFor("restarting", () => readLiveStatus()?.state === "restarting");
    await connected();
    await live?.stop();
    expect(readLiveStatus()).toBeNull();
    expect(sourceFreshness(getAppStateDb(), EVENT_SOURCE)).not.toContain("live updates");
  });

  it("shows a rejected pairing as re-pair needed", async () => {
    configure(true);
    setFake({ connect: "repair" });
    startLive();
    await waitFor("the re-pair mark", () => readLiveStatus()?.state === "repair_needed");
    await live?.stop();
    expect(readLiveStatus()?.state).toBe("repair_needed");
    configure(false);
    expect(readLiveStatus()).toBeNull();
  });

  it("stores pushed media from the process's own directory and removes it afterwards", async () => {
    configure(true);
    startLive();
    await connected();
    const mediaRoot = join(dir, "media-live");
    const processDir = await waitFor("the media directory", () => readdirSync(mediaRoot)[0]);
    const photo = join(mediaRoot, processDir, "m1-photo.jpg");
    writeFileSync(photo, "jpeg bytes");
    push(conversation("c1"), message("m9", "c1", { message_type: "mms", text: "", media: [{ media_id: "m1", name: "photo.jpg", mime_type: "image/jpeg", size: 10, status: "stored", path: photo }] }));
    await waitFor("the pushed photo", () => storedIds().length === 1);
    await live?.idle();
    expect(existsSync(photo)).toBe(false);
    await live?.stop();
    expect(readdirSync(mediaRoot)).toEqual([]);
  });
});
