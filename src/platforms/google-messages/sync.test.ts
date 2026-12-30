import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { wrapDatabase } from "../../db/pool";
import { getDb, initDb } from "../../db/schema";
import { Scheduler } from "../../scheduler";
import { loadConfig } from "../../config";
import { sourceFreshness } from "../../mcp/freshness";
import { runSourceOnce } from "../../sync/once";
import { runSyncSource } from "../../sync/run";
import { claimNextJob, enqueueJob } from "../../jobs/store";
import { LIVE_STATE_KEY } from "./live";
import { existingMediaManifest, mediaCopyUri } from "./existing-media";
import { EVENT_SOURCE } from "./parser";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { DEFAULT_STATE_DIR, resolveGoogleMessagesConfig } from "./sidecar";
import { googleMessagesRefresh, FULL_LISTING_INTERVAL_MS, googleMessagesSyncSource, MEDIA_STAGING_PREFIX, REACTION_REFRESH_MS, SYNC_OVERLAP_MS, type GoogleMessagesSyncState } from "./sync";

// Ofcom drama-range numbers, one per fixture conversation.
const CONTACT_NUMBERS: Record<string, string> = { "1": "+447700900001", "2": "+447700900002" };

const CONVERSATION = (id: string) => ({
  kind: "conversation",
  id,
  folder: "INBOX",
  is_group: false,
  type: "SMS",
  participants: [
    { participant_id: "1", number: "+447700900000", is_me: true, visible: true },
    { participant_id: "2", number: CONTACT_NUMBERS[id], name: `Contact ${id}`, is_me: false, visible: true },
  ],
});
const MESSAGE = (id: string, conversationId: string) => ({
  kind: "message",
  id,
  conversation_id: conversationId,
  timestamp_ms: Date.UTC(2026, 5, 1),
  direction: "incoming",
  message_type: "sms",
  sender_participant_id: "2",
  text: "hi",
});

/** An MMS whose photo the fake sidecar "downloads" into the media dir it is given (`__MEDIA__` is substituted). */
const MMS_WITH_PHOTO = {
  ...MESSAGE("101", "1"),
  message_type: "mms",
  text: "",
  media: [{ media_id: "m1", name: "photo.jpg", mime_type: "image/jpeg", width: 4, height: 3, size: 10, status: "stored", path: "__MEDIA__/m1-photo.jpg" }],
};

/** Conversation 1 completes. The second can stop before its completion record. */
function fixture(second: "done" | "error" | "corrupt" | "partial"): string {
  const records: unknown[] = [CONVERSATION("1"), MESSAGE("100", "1"), MMS_WITH_PHOTO, { kind: "conversation_done", id: "1", messages: 2 }, CONVERSATION("2"), MESSAGE("200", "2")];
  if (second === "done") records.push({ kind: "conversation_done", id: "2", messages: 1 });
  if (second === "error") records.push({ kind: "conversation_error", id: "2", error: "connection reset by peer" });
  const lines = records.map((r) => JSON.stringify(r));
  if (second === "corrupt") lines.push("{not json");
  return `${lines.join("\n")}\n`;
}

describe("google-messages sync source", () => {
  let dir: string;
  let binary: string;
  let argsLog: string;
  let stdinLog: string;
  let priorMediaPath: string | undefined;

  beforeEach(() => {
    dir = join(tmpdir(), `gmessages-sync-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    binary = join(dir, "fake-gmessages");
    argsLog = join(dir, "args.txt");
    stdinLog = join(dir, "stdin.txt");
    writeFileSync(join(dir, "fixture.jsonl"), fixture("done"));
    // Fake sidecar: records its arguments and the cursor map it was given on
    // stdin, writes one "downloaded" photo into the -media directory, then
    // replays fixture.jsonl. GMESSAGES_FAKE_FAIL exits non-zero;
    // GMESSAGES_FAKE_LINGER keeps running after its output, which a real
    // sidecar does when nobody drains stdout.
    writeFileSync(
      binary,
      [
        "#!/bin/sh",
        `echo "$@" >> "${argsLog}"`,
        `cat > "${stdinLog}"`,
        'if [ "$GMESSAGES_FAKE_FAIL" = "1" ]; then echo "boom" >&2; exit 3; fi',
        `MEDIA=""; while [ $# -gt 0 ]; do if [ "$1" = "-media" ]; then MEDIA="$2"; fi; if [ "$1" = "-existing-media" ]; then cp "$2" "${dir}/manifest.json"; fi; shift; done`,
        'printf "jpeg bytes" > "$MEDIA/m1-photo.jpg"',
        `sed "s#__MEDIA__#$MEDIA#g" "${join(dir, "fixture.jsonl")}"`,
        'if [ -f quiet ]; then exit 4; fi',
        'if [ "$GMESSAGES_FAKE_LINGER" = "1" ]; then trap \'kill $!; exit 143\' TERM; sleep 20 & wait $!; fi',
        "",
      ].join("\n"),
    );
    chmodSync(binary, 0o755);
    const db = getDb();
    initDb(db);
    db.prepare("DELETE FROM events WHERE source = ?").run(EVENT_SOURCE);
    db.close();
    deleteSyncState(getAppStateDb(), EVENT_SOURCE);
    mkdirSync(join(dir, "media-root"));
    priorMediaPath = process.env.TIMELINE_MEDIA_PATH;
    process.env.TIMELINE_MEDIA_PATH = join(dir, "media-root");
  });

  afterEach(() => {
    if (priorMediaPath === undefined) delete process.env.TIMELINE_MEDIA_PATH;
    else process.env.TIMELINE_MEDIA_PATH = priorMediaPath;
    rmSync(dir, { recursive: true, force: true });
    delete process.env.GMESSAGES_FAKE_FAIL;
    delete process.env.GMESSAGES_FAKE_LINGER;
  });

  const config = () => ({ account: "Owner", binary, state_dir: dir });
  const options = () => ({ verbose: false, config: { sources: { [EVENT_SOURCE]: config() } } });
  const state = () => getSyncState<GoogleMessagesSyncState>(getAppStateDb(), EVENT_SOURCE);
  const sentCursors = () => JSON.parse(readFileSync(stdinLog, "utf8")) as Record<string, number>;

  it("passes stored full copies for only this account, including successful retries", async () => {
    expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
    const db = getDb();
    const first = await existingMediaManifest(db, "Owner");
    expect(first["101"].m1).toMatchObject({ size: 10, path: join(dir, "media-root/google-messages/+447700900001/m1-photo.jpg") });
    expect(await existingMediaManifest(db, "Other")).toEqual({});
    // Old rows remain usable without the new copy marker.
    db.run("UPDATE attachments SET original_uri = NULL WHERE source = ?", [EVENT_SOURCE]);
    expect(await existingMediaManifest(db, "Owner")).toEqual(first);
    // A legacy full copy might have been overwritten with a smaller thumbnail.
    db.run("UPDATE attachments SET file_size = 5 WHERE source = ?", [EVENT_SOURCE]);
    expect(await existingMediaManifest(db, "Owner")).toEqual({});
    db.run("UPDATE attachments SET file_size = 10 WHERE source = ?", [EVENT_SOURCE]);
    // A legacy thumbnail must still be upgraded; a later successful download
    // gets its copy identity from the attachment, not immutable raw_data.
    db.run("UPDATE events SET raw_data = json_set(raw_data, '$.media[0].status', 'thumbnail') WHERE source = ? AND source_id = '101'", [EVENT_SOURCE]);
    expect(await existingMediaManifest(db, "Owner")).toEqual({});
    db.close();
    expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
    const reopened = getDb();
    expect(await existingMediaManifest(reopened, "Owner")).toEqual(first);
    // A thumbnail written by the new importer must not inherit a legacy
    // full-size status from raw_data.
    reopened.run("UPDATE attachments SET original_uri = ? WHERE source = ?", [mediaCopyUri("m1", "thumbnail"), EVENT_SOURCE]);
    expect(await existingMediaManifest(reopened, "Owner")).toEqual({});
    reopened.run("UPDATE attachments SET original_uri = ? WHERE source = ?", [mediaCopyUri("m1", "stored"), EVENT_SOURCE]);
    reopened.close();
    // Simulate the Go sidecar's verified cache hit. It emits no staging path.
    writeFileSync(join(dir, "fixture.jsonl"), [CONVERSATION("1"), { ...MMS_WITH_PHOTO, media: [{ media_id: "m1", status: "cached" }] }].map((record) => JSON.stringify(record)).join("\n"));
    const cached = await googleMessagesSyncSource.sync(options());
    expect(cached).toMatchObject({ success: true, eventsAdded: 0, metadata: { attachmentsCached: 1, attachmentsStored: 0, attachmentsFailed: 0 } });
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toEqual(first);
    expect(readFileSync(first["101"].m1.path, "utf8")).toBe("jpeg bytes");
  });

  it("refreshes one archived group through an interrupted page and hides an ambiguous group", async () => {
    writeFileSync(join(dir, "session.json"), "{}");
    const group = { ...CONVERSATION("1"), is_group: true, folder: "ARCHIVE", participants: [
      ...CONVERSATION("1").participants, { participant_id: "3", number: "+15550100", is_me: false, visible: true },
    ] };
    const replay = (...records: unknown[]) => writeFileSync(join(dir, "fixture.jsonl"), records.map(r => JSON.stringify(r)).join("\n"));
    const done = { kind: "conversation_done", id: "1", messages: 1 };
    replay(group, MMS_WITH_PHOTO, done);
    expect((await runSourceOnce(googleMessagesSyncSource, { config: config() })).result?.success).toBe(true);
    const initial = state()!;
    const db = getDb();
    try {
      const conversationId = db.query<{ key: string }, []>("SELECT conversation_id AS key FROM events WHERE source = 'google-messages' LIMIT 1").get()!.key;
      const resolve = () => googleMessagesRefresh.resolve({ accounts: ["Owner"], settings: config(), conversationId, db: wrapDatabase(db) });
      const check = await resolve();
      if (!check.ok) throw new Error(check.reason);
      replay(group, MESSAGE("102", "1"));
      expect((await googleMessagesRefresh.run(check.target, options())).success).toBe(false);
      expect(state()).toEqual(initial);
      const cached = { ...MMS_WITH_PHOTO, media: [{ media_id: "m1", status: "cached" }] };
      replay(group, MESSAGE("102", "1"), cached, done);
      expect(await googleMessagesRefresh.run(check.target, options())).toMatchObject({ success: true, eventsAdded: 0, metadata: { attachmentsCached: 1 } });
      expect(sentCursors()).toEqual({ "1": initial.conversations["1"] - SYNC_OVERLAP_MS });
      expect(readFileSync(argsLog, "utf8")).toContain("-conversation 1");
      expect(state()).toEqual({ ...initial, conversations: { "1": expect.any(Number) } });
      expect(state()!.conversations["1"]).toBeGreaterThan(initial.conversations["1"]);
      replay({ ...group, id: "2" }, MESSAGE("103", "2"), { ...done, id: "2" });
      expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
      expect((await resolve()).ok).toBe(false);
    } finally {
      db.close();
    }
  });

  it("repairs a corrupt stored attachment after the sidecar fetches it again", async () => {
    await googleMessagesSyncSource.sync(options());
    const path = join(dir, "media-root/google-messages/+447700900001/m1-photo.jpg");
    writeFileSync(path, "bad! bytes");
    expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("jpeg bytes");
    rmSync(path);
    expect((await googleMessagesSyncSource.sync(options())).success).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("jpeg bytes");
  });

  it("refuses to sync without an account, binary, or pairing", async () => {
    expect(await googleMessagesSyncSource.canSync({})).toMatch(/account/);
    expect(await googleMessagesSyncSource.canSync({ account: "Owner", binary: join(dir, "missing"), state_dir: dir })).toMatch(/not found/);
    expect(await googleMessagesSyncSource.canSync(config())).toMatch(/Not paired/);
    writeFileSync(join(dir, "session.json"), "{}");
    expect(await googleMessagesSyncSource.canSync(config())).toBeNull();
  });

  it("imports the sidecar output and advances one cursor per completed conversation", async () => {
    writeFileSync(join(dir, "session.json"), "{}");
    const before = Date.now();
    const first = await runSourceOnce(googleMessagesSyncSource, { config: config() });
    expect(first.result).toMatchObject({ success: true, eventsAdded: 3, metadata: { conversationsDone: 2, resumedConversations: 0, attachmentsStored: 1 } });
    expect(first.events.inserted.byType).toEqual({ "mms:received": 1, "sms:received": 2 });
    const args = readFileSync(argsLog, "utf8").trim();
    expect(args).toMatch(new RegExp(`^dump -folder all -cursors - -media ${dir}/${MEDIA_STAGING_PREFIX}\\S+ -existing-media \\S+$`));
    expect(sentCursors()).toEqual({});
    // The staging directory lives only for the run.
    expect(readdirSync(dir).filter((entry) => entry.startsWith(MEDIA_STAGING_PREFIX))).toEqual([]);

    const after = first.state[EVENT_SOURCE] as GoogleMessagesSyncState;
    expect(Object.keys(after.conversations).sort()).toEqual(["1", "2"]);
    expect(after.conversations["1"]).toBeGreaterThanOrEqual(before);

    const second = await runSourceOnce(googleMessagesSyncSource, { config: config() });
    expect(second.result).toMatchObject({ success: true, eventsAdded: 0, metadata: { skipped: 3, resumedConversations: 2, attachmentsStored: 1 } });
    expect(second.events.inserted.count).toBe(0);
    expect(sentCursors()).toEqual({ "1": after.conversations["1"] - SYNC_OVERLAP_MS, "2": after.conversations["2"] - SYNC_OVERLAP_MS });

    const db = getDb();
    const row = db.prepare("SELECT type, people FROM events WHERE source = ? AND source_id = '100'").get(EVENT_SOURCE) as { type: string; people: string };
    const attachment = db
      .prepare("SELECT a.status, a.storage_path, a.mime_type, a.width FROM attachments a JOIN events e ON e.id = a.event_id WHERE e.source = ? AND e.source_id = '101'")
      .all(EVENT_SOURCE) as Array<{ status: string; storage_path: string; mime_type: string; width: number }>;
    db.close();
    expect(row.type).toBe("sms:received");
    expect(JSON.parse(row.people)).toEqual(["phone:+447700900001", "phone:+447700900000"]);
    expect(attachment).toEqual([{ status: "stored", storage_path: "google-messages/+447700900001/m1-photo.jpg", mime_type: "image/jpeg", width: 4 }]);
    expect(existsSync(join(dir, "media-root", "google-messages/+447700900001/m1-photo.jpg"))).toBe(true);
  });

  it("probes a quiet phone without live updates and resumes only completed threads", async () => {
    const db = getAppStateDb();
    writeFileSync(join(dir, "session.json"), "{}");
    writeFileSync(join(dir, "quiet"), "");
    writeFileSync(join(dir, "fixture.jsonl"), fixture("partial"));
    db.run("INSERT OR REPLACE INTO sync_sources(source, enabled, settings) VALUES (?, 1, ?)", [EVENT_SOURCE, JSON.stringify(config())]);
    const scheduler = new Scheduler(await loadConfig(), { syncSources: [googleMessagesSyncSource] });
    const run = () => scheduler.runNow(EVENT_SOURCE, null, undefined, "scheduler");
    try {
      expect(await run()).toMatchObject({ success: true, skipped: true, eventsAdded: 3, metadata: { skipReason: "Phone not responding" } });
      expect(state()?.listedThrough).toBeUndefined();
      expect(Object.keys(state()?.conversations ?? {})).toEqual(["1"]);
      expect(db.query("SELECT skipped, events_added FROM sync_log WHERE source = ? ORDER BY id DESC LIMIT 1").get(EVENT_SOURCE))
        .toEqual({ skipped: 1, events_added: 3 });
      expect(sourceFreshness(db, EVENT_SOURCE)).toContain("waiting for phone since");
      writeFileSync(join(dir, "fixture.jsonl"), fixture("error"));
      expect(await run()).toMatchObject({ success: false, error: expect.stringContaining("could not be fully paged") });
      writeFileSync(join(dir, "fixture.jsonl"), fixture("corrupt"));
      expect(await run()).toMatchObject({ success: false, error: expect.stringContaining("Invalid Google Messages") });
      process.env.GMESSAGES_FAKE_FAIL = "1";
      expect(await run()).toMatchObject({ success: false, error: expect.stringContaining("boom") });
      delete process.env.GMESSAGES_FAKE_FAIL;
      rmSync(join(dir, "quiet"));
      writeFileSync(join(dir, "fixture.jsonl"), fixture("done"));
      expect(await run()).toMatchObject({ success: true, eventsAdded: 0 });
      expect(Object.keys(sentCursors())).toEqual(["1"]);
      expect(state()?.listedThrough).toBeDefined();
      expect(sourceFreshness(db, EVENT_SOURCE)).not.toContain("waiting for phone");
      chmodSync(binary, 0o644);
      expect(await run()).toMatchObject({ success: false, error: expect.stringContaining("not executable") });
    } finally {
      scheduler.stop();
      db.run("DELETE FROM sync_sources WHERE source = ?", [EVENT_SOURCE]);
      deleteSyncState(db, LIVE_STATE_KEY);
    }
  });

  it("sweeps a staging directory an earlier run left behind", async () => {
    const stale = join(dir, `${MEDIA_STAGING_PREFIX}stale`);
    mkdirSync(stale);
    writeFileSync(join(stale, "leftover.bin"), "x");
    const result = await googleMessagesSyncSource.sync(options());
    expect(result.success).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });

  it("keeps the cursor of a conversation the sidecar could not fully page", async () => {
    writeFileSync(join(dir, "fixture.jsonl"), fixture("error"));
    const result = await googleMessagesSyncSource.sync(options());
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/1 conversation\(s\) could not be fully paged.*: 2/);
    expect(result.eventsAdded).toBe(3); // messages fetched before the failure are kept
    expect(Object.keys(state()?.conversations ?? {})).toEqual(["1"]);
  });

  describe("conversation listing", () => {
    const lastArgs = () => readFileSync(argsLog, "utf8").trim().split("\n").at(-1) ?? "";
    const seedState = (overrides: Partial<GoogleMessagesSyncState>) =>
      setSyncState(getAppStateDb(), EVENT_SOURCE, { conversations: {}, ...overrides });

    it("lists everything until a clean full run, then stops at the last clean run", async () => {
      await googleMessagesSyncSource.sync(options());
      expect(lastArgs()).not.toContain("-list-until");
      const firstRun = state();
      if (!firstRun?.listedThrough) throw new Error("expected listedThrough");
      expect(firstRun.fullListingAt).toBe(firstRun.listedThrough);

      await googleMessagesSyncSource.sync(options());
      expect(lastArgs()).toEndWith(`-list-until ${firstRun.listedThrough - SYNC_OVERLAP_MS}`);
      const secondRun = state();
      if (!secondRun?.listedThrough) throw new Error("expected listedThrough");
      expect(secondRun.listedThrough).toBeGreaterThanOrEqual(firstRun.listedThrough);
      expect(secondRun.fullListingAt).toBe(firstRun.fullListingAt);
    });

    it("keeps listing everything after an interrupted first run", async () => {
      writeFileSync(join(dir, "fixture.jsonl"), fixture("error"));
      await googleMessagesSyncSource.sync(options());
      expect(state()?.listedThrough).toBeUndefined();
      expect(Object.keys(state()?.conversations ?? {})).toEqual(["1"]);

      writeFileSync(join(dir, "fixture.jsonl"), fixture("done"));
      await googleMessagesSyncSource.sync(options());
      expect(lastArgs()).not.toContain("-list-until");
    });

    it("does not move the cutoff past a run that failed", async () => {
      const listedThrough = Date.now() - 3 * SYNC_OVERLAP_MS;
      const fullListingAt = listedThrough;
      seedState({ listedThrough, fullListingAt });
      const cutoff = `-list-until ${listedThrough - SYNC_OVERLAP_MS}`;

      writeFileSync(join(dir, "fixture.jsonl"), fixture("error"));
      await googleMessagesSyncSource.sync(options());
      expect(lastArgs()).toEndWith(cutoff);
      expect(state()?.listedThrough).toBe(listedThrough);

      process.env.GMESSAGES_FAKE_FAIL = "1";
      await googleMessagesSyncSource.sync(options());
      expect(lastArgs()).toEndWith(cutoff);
      expect(state()?.listedThrough).toBe(listedThrough);
    });

    it("lists everything again once the last full listing is a day old", async () => {
      const fullListingAt = Date.now() - FULL_LISTING_INTERVAL_MS;
      seedState({ listedThrough: Date.now() - SYNC_OVERLAP_MS, fullListingAt });
      const before = Date.now();
      await googleMessagesSyncSource.sync(options());
      expect(lastArgs()).not.toContain("-list-until");
      expect(state()?.fullListingAt).toBeGreaterThanOrEqual(before);
    });
  });

  describe("reaction refresh", () => {
    const CONVERSATION_CURSOR = Date.UTC(2026, 5, 1);
    const seedCursor = (overrides: Partial<GoogleMessagesSyncState>) =>
      setSyncState(getAppStateDb(), EVENT_SOURCE, { conversations: { "1": CONVERSATION_CURSOR }, ...overrides });

    it("re-fetches the refresh window on a full listing", async () => {
      await googleMessagesSyncSource.sync(options());
      seedCursor({ listedThrough: Date.now(), fullListingAt: Date.now() - FULL_LISTING_INTERVAL_MS });
      await googleMessagesSyncSource.sync(options());
      expect(sentCursors()["1"]).toBe(CONVERSATION_CURSOR - REACTION_REFRESH_MS);
    });

    it("re-fetches only the overlap between full listings", async () => {
      seedCursor({ listedThrough: Date.now(), fullListingAt: Date.now() });
      await googleMessagesSyncSource.sync(options());
      expect(sentCursors()["1"]).toBe(CONVERSATION_CURSOR - SYNC_OVERLAP_MS);
    });

    it("reports a late reaction as an updated event and still advances the cursor", async () => {
      await googleMessagesSyncSource.sync(options());
      const lines = fixture("done")
        .trim()
        .split("\n")
        .map((line) => {
          const record = JSON.parse(line) as { kind: string; id: string };
          return JSON.stringify(record.kind === "message" && record.id === "100" ? { ...record, reactions: [{ emoji: "❤️", participant_ids: ["1"] }] } : record);
        });
      writeFileSync(join(dir, "fixture.jsonl"), `${lines.join("\n")}\n`);
      const before = Date.now();
      const result = await googleMessagesSyncSource.sync(options());
      expect(result).toMatchObject({ success: true, eventsAdded: 0, eventsUpdated: 1, metadata: { reactionsUpdated: 1 } });
      expect(state()?.conversations["1"]).toBeGreaterThanOrEqual(before);

      const db = getDb();
      const row = db
        .prepare("SELECT json_extract(raw_data, '$.reactions[0].emoji') AS emoji FROM events WHERE source = ? AND source_id = '100'")
        .get(EVENT_SOURCE) as { emoji: string };
      db.close();
      expect(row.emoji).toBe("❤️");
    });
  });

  it("keeps cursors persisted before an interruption and kills the lingering sidecar", async () => {
    writeFileSync(join(dir, "fixture.jsonl"), fixture("corrupt"));
    process.env.GMESSAGES_FAKE_LINGER = "1";
    const started = Date.now();
    const result = await googleMessagesSyncSource.sync(options());
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Invalid Google Messages JSONL/);
    expect(Date.now() - started).toBeLessThan(5_000);
    // Conversation 1 completed before the bad line, so the next run resumes past it.
    expect(Object.keys(state()?.conversations ?? {})).toEqual(["1"]);
  });

  it("reports a failing sidecar with its stderr", async () => {
    process.env.GMESSAGES_FAKE_FAIL = "1";
    const result = await googleMessagesSyncSource.sync(options());
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/exited with code 3: boom/);
    expect(state()).toBeNull();
  });

  it("defers a claimed catch-up during a stall and logs why recovery ran even on failure", async () => {
    const appDb = getAppStateDb();
    writeFileSync(join(dir, "session.json"), "{}");
    const transitions = [{ state: "live", at: new Date().toISOString() }];
    const claim = () => {
      const { jobId } = enqueueJob({
        kind: "sync", source: EVENT_SOURCE, trigger: "scheduler",
        dedupeKey: `catch-up:${EVENT_SOURCE}`, payload: { catchUpReason: "phone_responding" },
      });
      expect(claimNextJob({ workerId: "test", leaseMs: 30_000, syncSource: EVENT_SOURCE })?.id).toBe(jobId);
      return jobId;
    };
    const run = (jobId: number) => runSyncSource({
      appDb, source: googleMessagesSyncSource, jobId, config: options().config, intervalMs: 3_600_000, scheduled: true,
    });
    const history = (jobId: number) => {
      const row = appDb.query<{ metadata: string }, [string, number]>(
        "SELECT metadata FROM sync_log WHERE source = ? AND job_id = ? ORDER BY id DESC LIMIT 1",
      ).get(EVENT_SOURCE, jobId);
      return JSON.parse(row!.metadata);
    };
    const metadata = { catchUpReason: "phone_responding", connectionTransitions: transitions };
    appDb.prepare("DELETE FROM jobs WHERE source = ?").run(EVENT_SOURCE);
    try {
      const stalled = claim();
      setSyncState(appDb, LIVE_STATE_KEY, { transitions, phoneUnresponsiveSince: Date.now() });
      expect(await run(stalled)).toMatchObject({ ran: false, result: { success: true, skipped: true } });
      expect(history(stalled)).toMatchObject({ ...metadata, skipReason: "Phone not responding" });
      expect(existsSync(argsLog)).toBe(false);

      setSyncState(appDb, LIVE_STATE_KEY, { transitions });
      process.env.GMESSAGES_FAKE_FAIL = "1";
      const failed = claim();
      expect(await run(failed)).toMatchObject({ ran: true, result: { success: false } });
      expect(history(failed)).toMatchObject(metadata);

      delete process.env.GMESSAGES_FAKE_FAIL;
      const recovered = claim();
      expect(await run(recovered)).toMatchObject({ ran: true, result: { success: true } });
      expect(history(recovered)).toMatchObject({ ...metadata, conversationsDone: 2 });
    } finally {
      deleteSyncState(appDb, LIVE_STATE_KEY);
      appDb.prepare("DELETE FROM jobs WHERE source = ?").run(EVENT_SOURCE);
    }
  });
});


describe("Google Messages binary defaults", () => {
  const previousRoot = process.env.TIMELINE_RESOURCE_ROOT;
  const previousBinDir = process.env.TIMELINE_BIN_DIR;
  let root: string;
  beforeEach(() => {
    root = join(tmpdir(), `gmessages-bundle-${randomUUID()}`);
    mkdirSync(join(root, "Resources"), { recursive: true });
    mkdirSync(join(root, "bin"));
    delete process.env.TIMELINE_RESOURCE_ROOT;
    process.env.TIMELINE_BIN_DIR = join(root, "bin");
  });
  afterEach(() => {
    if (previousRoot === undefined) delete process.env.TIMELINE_RESOURCE_ROOT;
    else process.env.TIMELINE_RESOURCE_ROOT = previousRoot;
    if (previousBinDir === undefined) delete process.env.TIMELINE_BIN_DIR;
    else process.env.TIMELINE_BIN_DIR = previousBinDir;
    rmSync(root, { recursive: true, force: true });
  });
  it("uses the documented standalone path outside the bundle", () => {
    const config = resolveGoogleMessagesConfig({ account: "Owner" });
    expect(config).toEqual({ account: "Owner", binary: `${process.env.HOME}/.local/share/timeline-gmessages/timeline-gmessages`, stateDir: `${process.env.HOME}/.local/share/timeline-gmessages` });
  });
  it("uses a relocated bundle while preserving the state directory", () => {
    const binary = join(root, "bin", "timeline-gmessages");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    process.env.TIMELINE_RESOURCE_ROOT = join(root, "Resources");
    expect(resolveGoogleMessagesConfig({ account: "Owner" })).toEqual({ account: "Owner", binary, stateDir: `${process.env.HOME}/.local/share/timeline-gmessages` });
    expect(googleMessagesSyncSource.configSchema?.find((field) => field.key === "binary")?.default).toBe(binary);
    expect(googleMessagesSyncSource.configSchema?.find((field) => field.key === "state_dir")?.default).toBe(DEFAULT_STATE_DIR);
  });
  it("fails on a missing packaged binary without falling back, and honors explicit overrides", () => {
    process.env.TIMELINE_RESOURCE_ROOT = join(root, "Resources");
    expect(() => resolveGoogleMessagesConfig({ account: "Owner" })).toThrow("Packaged Google Messages sidecar is missing");
    const binary = join(root, "custom-sidecar");
    expect(resolveGoogleMessagesConfig({ account: "Owner", binary })).toMatchObject({ binary });
    expect(resolveGoogleMessagesConfig({ account: "Owner", binary: "~/.local/share/timeline-gmessages/timeline-gmessages" })).toMatchObject({ binary: `${process.env.HOME}/.local/share/timeline-gmessages/timeline-gmessages` });
  });
});
