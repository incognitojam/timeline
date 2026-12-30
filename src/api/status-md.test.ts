import { afterEach, describe, expect, it } from "bun:test";
import { deleteSyncState, getAppStateDb, setSyncState } from "../db/app-state";
import { getDb } from "../db/schema";
import { sourceFreshness } from "../mcp/freshness";
import { upsertSyncSourcePatch } from "../sync/config";
import { recordSkippedSync } from "../sync/log";
import { seed } from "../testing/seed";
import { app } from "./index";
import { setServiceComponents } from "./status";

it("reports the latest processed file type in inbox status", async () => {
  const db = getAppStateDb();
  const source = "test-inbox-source";
  try {
    db.prepare(
      `INSERT INTO processed_files (source, file_path, file_hash, file_size, processed_at, detected_type)
       VALUES (?, 'new.json', 'new', 20, '2026-01-02 00:00:00', 'json'),
              (?, 'old.csv', 'old', 10, '2026-01-01 00:00:00', 'csv')`,
    ).run(source, source);

    const response = await app.request("/api/status");
    expect(response.status).toBe(200);
    const status = await response.json();
    expect(status.inbox.sources).toContainEqual({
      source,
      filesProcessed: 2,
      totalSize: 20,
      totalEvents: 0,
      lastProcessed: "2026-01-02 00:00:00",
      lastDetectedType: "json",
    });
  } finally {
    db.prepare("DELETE FROM processed_files WHERE source = ?").run(source);
  }
});

describe("/status.md sync history", () => {
  const sources = ["remote-agents", "test-deferred-source"];

  afterEach(() => {
    const db = getAppStateDb();
    for (const source of sources) db.prepare("DELETE FROM sync_log WHERE source = ?").run(source);
  });

  function insertRun(row: { source: string; skipped: number; eventsAdded: number; metadata: unknown }) {
    getAppStateDb()
      .prepare(
        `INSERT INTO sync_log (source, started_at, finished_at, success, skipped, events_added, events_updated, duration_ms, metadata)
         VALUES (?, datetime('now', '+1 day'), datetime('now', '+1 day'), 1, ?, ?, 0, 1500, ?)`,
      )
      .run(row.source, row.skipped, row.eventsAdded, JSON.stringify(row.metadata));
  }

  it("shows why a run was deferred", async () => {
    insertRun({
      source: "test-deferred-source",
      skipped: 1,
      eventsAdded: 0,
      metadata: { guard: "network", skipReason: "on a blocked Wi-Fi network" },
    });

    const res = await app.request("/status.md");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("| test-deferred-source | deferred: on a blocked Wi-Fi network |");
  });

  it("shows repeated scheduled deferrals as one line and counts each one", async () => {
    const deferral = {
      source: "test-deferred-source",
      success: true,
      skipped: true,
      eventsAdded: 0,
      eventsUpdated: 0,
      durationMs: 5,
      metadata: { guard: "network", skipReason: "on a blocked Wi-Fi network" },
    };
    for (let i = 0; i < 3; i++) recordSkippedSync(getAppStateDb(), null, deferral, true);
    const { start, end } = getAppStateDb()
      .prepare("SELECT substr(started_at, 12, 5) AS start, substr(finished_at, 12, 5) AS end FROM sync_log WHERE source = ?")
      .get(deferral.source) as { start: string; end: string };

    const text = await (await app.request("/status.md")).text();
    expect(text).toContain(`| test-deferred-source | deferred 3 times, ${start} to ${end}: on a blocked Wi-Fi network |`);
    expect(text).toContain("| test-deferred-source | 3 | - | 3 |");
  });

  it("shows a run that found nothing new as no changes and leaves it out of the deferred count", async () => {
    insertRun({
      source: "test-deferred-source",
      skipped: 1,
      eventsAdded: 0,
      metadata: { skipReason: "No new DM messages", requests: 1 },
    });

    const text = await (await app.request("/status.md")).text();
    expect(text).toContain("| test-deferred-source | no changes: No new DM messages |");
    expect(text).toContain("| test-deferred-source | 1 | 100% | - |");
  });

  it("shows per-target details of a remote agents pull", async () => {
    insertRun({
      source: "remote-agents",
      skipped: 0,
      eventsAdded: 5,
      metadata: {
        host: "alice@agent-host",
        account: "alice@agent-host",
        targets: [
          { target: "claude-code", eventsAdded: 3, files: 2, bytes: 2048 },
          { target: "codex", eventsAdded: 2, files: 1, bytes: 1536 },
        ],
      },
    });

    const res = await app.request("/status.md");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(
      "| remote-agents | OK +5 events (1.5s); from alice@agent-host: claude-code +3 (2 KB mirrored), codex +2 (1.5 KB mirrored) |",
    );
  });
});

describe("/status.md sources", () => {
  afterEach(() => {
    getDb().prepare("DELETE FROM events WHERE source IN ('wakatime', 'swarm')").run();
    const appDb = getAppStateDb();
    appDb.prepare("DELETE FROM sync_sources WHERE source IN ('wakatime', 'swarm')").run();
    appDb.prepare("DELETE FROM sync_log WHERE source = 'wakatime'").run();
  });

  it("names a quiet source and says its sync still succeeds", async () => {
    const db = getDb();
    const insert = db.prepare(
      "INSERT INTO events (source, source_id, type, timestamp, raw_data, imported_at) VALUES (?, ?, 'test', ?, '{}', ?)",
    );
    seed(db, () => {
      for (let day = 0; day < 60; day++) {
        // WakaTime went quiet 12 days ago; Swarm checks in every few days and is current.
        const wakatime = new Date(Date.now() - (12 + day) * 86_400_000);
        insert.run("wakatime", `w${day}`, wakatime.toISOString(), wakatime.toISOString().replace("T", " ").slice(0, 19));
        const swarm = new Date(Date.now() - (1 + day * 3) * 86_400_000);
        insert.run("swarm", `s${day}`, swarm.toISOString(), swarm.toISOString().replace("T", " ").slice(0, 19));
      }
    });
    upsertSyncSourcePatch("wakatime", { enabled: true }, getAppStateDb());
    upsertSyncSourcePatch("swarm", { enabled: true }, getAppStateDb());
    getAppStateDb()
      .prepare(
        `INSERT INTO sync_log (source, started_at, finished_at, success, skipped, events_added, events_updated, duration_ms)
         VALUES ('wakatime', datetime('now', '-5 minutes'), datetime('now', '-5 minutes'), 1, 0, 0, 0, 800)`,
      )
      .run();

    const res = await app.request("/status.md");
    const text = await res.text();
    expect(text).toContain("| Quiet sources | wakatime |");
    expect(text).toContain(
      "| wakatime | " +
        new Date(Date.now() - 12 * 86_400_000).toISOString().slice(0, 10) +
        " (12d ago) | **Quiet**: quiet 12d, usually at most 1d without new events; last sync succeeded 5m ago |",
    );
    expect(text).toMatch(/\| swarm \| [\d-]+ \(1d ago\) \| OK, usually at most 3d without new events \|/);

    getAppStateDb().run(
      `INSERT INTO sync_log (source, started_at, finished_at, success, skipped, metadata)
       VALUES ('wakatime', datetime('now', '-1 minute'), datetime('now', '-1 minute'), 1, 1, '{"cancelled":true}')`,
    );
    expect(await (await app.request("/status.md")).text()).toContain("last sync was interrupted 1m ago");
  });
});

describe("retired source freshness", () => {
  const sources = ["steam-friends", "fitbit", "monzo", "trakt"];
  afterEach(() => {
    for (const source of sources) {
      getDb().prepare("DELETE FROM events WHERE source = ?").run(source);
      getAppStateDb().prepare("DELETE FROM sync_sources WHERE source = ?").run(source);
    }
  });

  it("distinguishes retired, import-only, disabled and quiet enabled sources without deleting settings", async () => {
    const db = getDb();
    const insert = db.prepare(
      "INSERT INTO events (source, source_id, type, timestamp, raw_data, imported_at) VALUES (?, ?, 'test', ?, '{}', ?)",
    );
    seed(db, () => {
      for (const source of sources) {
        for (let day = 10; day < 200; day++) {
          const date = new Date(Date.now() - day * 86_400_000).toISOString();
          insert.run(source, `retirement-${day}`, date, date);
        }
      }
    });
    for (const source of sources) upsertSyncSourcePatch(source, { enabled: source !== "trakt" }, getAppStateDb());

    const response = await app.request("/api/status");
    expect(response.status).toBe(200);
    const status = await response.json();
    const bySource = new Map(status.freshness.map((entry: { source: string }) => [entry.source, entry]));
    expect(bySource.get("steam-friends")).toMatchObject({ status: "unchecked", reason: "retired" });
    expect(bySource.get("fitbit")).toMatchObject({ status: "quiet", feed: "imports" });
    expect(bySource.get("monzo")).toMatchObject({ status: "quiet", feed: "sync" });
    expect(bySource.get("trakt")).toMatchObject({ status: "unchecked", reason: "sync-off" });

    const markdown = await (await app.request("/status.md")).text();
    expect(markdown).toMatch(/\| steam-friends \| .* \| Not checked: source retired \|/);
    expect(markdown).toMatch(/\| trakt \| .* \| Not checked: sync turned off \|/);
    for (const source of ["fitbit", "monzo"]) {
      expect(markdown).toMatch(new RegExp(`\\| ${source} \\| .* \\| \\*\\*Quiet\\*\\*:`));
    }
    expect(getAppStateDb().query("SELECT enabled FROM sync_sources WHERE source = 'steam-friends'").get()).toEqual({ enabled: 1 });
  });
});

describe("/status.md live sources", () => {
  afterEach(() => {
    setServiceComponents({ schedulerEnabled: false });
    const appDb = getAppStateDb();
    appDb.prepare("DELETE FROM sync_sources WHERE source = 'google-messages'").run();
    deleteSyncState(appDb, "google-messages:live");
  });

  it("reports the live default, stale heartbeat fallback and custom interval even between scheduler ticks", async () => {
    setServiceComponents({ schedulerEnabled: true });
    const db = getAppStateDb();
    const name = "google-messages";
    upsertSyncSourcePatch(name, { enabled: true, interval: null, settings: { live: true } }, db);
    const now = Date.now();
    const check = async (expected: string, intervalMs: number) => {
      const { sources } = await (await app.request("/api/sync/sources")).json();
      expect(sources.find((s: { name: string }) => s.name === name)).toMatchObject({
        effectiveInterval: expected, effectiveIntervalMs: intervalMs,
      });
      const { scheduler } = await (await app.request("/api/status")).json();
      expect(scheduler.sources.find((s: { source: string }) => s.source === name).intervalMs).toBe(intervalMs);
      expect(sourceFreshness(db, name)).toContain(`enabled every ${expected}`);
    };
    setSyncState(db, "google-messages:live", { connection: { state: "live", since: now }, heartbeatAt: now });
    await check("1h", 3_600_000);
    db.run("INSERT INTO scheduler_state(source, interval_ms) VALUES (?, 3600000)", [name]);
    try {
      const stale = now - 600_000;
      setSyncState(db, "google-messages:live", { connection: { state: "live", since: stale }, heartbeatAt: stale });
      await check("30m", 1_800_000);
      upsertSyncSourcePatch(name, { interval: "45m" }, db);
      await check("45m", 2_700_000);
    } finally {
      db.run("DELETE FROM scheduler_state WHERE source = ?", [name]);
    }
  });

  it("shows the wait and last complete sync without a listener", async () => {
    setServiceComponents({ schedulerEnabled: true });
    const db = getAppStateDb();
    const name = "google-messages";
    upsertSyncSourcePatch(name, { enabled: true, settings: { account: "Owner", live: false } }, db);
    setSyncState(db, "google-messages:live", { phoneUnresponsiveSince: Date.parse("2026-01-02T03:00:00Z") });
    db.run(`INSERT INTO sync_log(source, started_at, finished_at, success, skipped)
      VALUES (?, '2026-01-02 02:20:00', '2026-01-02 02:21:00', 1, 0),
             (?, '2026-01-02 03:00:00', '2026-01-02 03:01:00', 1, 1)`, [name, name]);
    try {
      expect(await (await app.request("/status.md")).text()).toContain(
        "Waiting for phone since 2026-01-02 03:00 UTC · last successful sync 2026-01-02 02:21 UTC",
      );
      const freshness = sourceFreshness(db, name);
      expect(freshness).toStartWith("google-messages: 2026-01-02 02:21:00");
      expect(freshness).toContain("waiting for phone since 2026-01-02 03:00:00");
    } finally {
      db.run("DELETE FROM sync_log WHERE source = ?", [name]);
    }
  });

  it("says how a live source's connection is doing, and nothing once it is gone", async () => {
    setServiceComponents({ schedulerEnabled: true });
    const appDb = getAppStateDb();
    upsertSyncSourcePatch("google-messages", { enabled: true, settings: { account: "Owner", live: true } }, appDb);
    const now = Date.now();
    setSyncState(appDb, "google-messages:live", { connection: { state: "reconnecting", since: now - 120_000 }, heartbeatAt: now, lastPushAt: now - 600_000 });

    const body = await (await app.request("/status.md")).text();
    expect(body).toContain("- **google-messages** live updates: reconnecting, started 2m ago");

    const status = await (await app.request("/api/status")).json();
    const source = status.scheduler.sources.find((s: { source: string }) => s.source === "google-messages");
    expect(source.live).toEqual({ state: "reconnecting", since: new Date(now - 120_000).toISOString(), lastPushAt: new Date(now - 600_000).toISOString() });

    setSyncState(appDb, "google-messages:live", {});
    expect(await (await app.request("/status.md")).text()).not.toContain("live updates");
  });
});
