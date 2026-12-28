import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../db/sqlite";
import { initDb } from "../db/schema";
import { backupHistorySyncSource } from "../sync/sources/backup-history";
import { backupHistory, repositoryEnvironment } from "./history";

// A backup needs more free space than an in-memory temporary directory may have.
let freeSpace: Mock<typeof fs.statfsSync>;
beforeEach(() => {
  freeSpace = spyOn(fs, "statfsSync").mockReturnValue({ bavail: 1024 ** 4, bsize: 1 } as ReturnType<typeof fs.statfsSync>);
});
afterEach(() => { freeSpace.mockRestore(); });

test("a scratch run cannot rotate service backups, and R2 needs an explicit destination", async () => {
  const result = await backupHistorySyncSource.sync({
    config: { sources: { "backup-history": { enabled: true } } }, verbose: false,
  });
  expect(result).toMatchObject({ success: false, error: "Run History Backup from the Timeline service" });
  const other = await backupHistorySyncSource.sync({
    config: { sources: { "backup-history": { enabled: true } } }, verbose: false, jobId: 1,
  });
  expect(other).toMatchObject({ success: false, error: "History Backup requires the database configured on the host" });
  const r2 = { enabled: true, account_id: "a".repeat(32), bucket: "test-bucket" };
  expect(() => repositoryEnvironment(JSON.parse(JSON.stringify({ ...r2, bucket: undefined })))).toThrow("account and bucket");
  expect(() => repositoryEnvironment(JSON.parse(JSON.stringify({ ...r2, enabled: "false" })))).toThrow("account and bucket");
});

const sqlite = Bun.which("sqlite3");
const installed = Bun.which("restic") && sqlite;

test.skipIf(!installed)("restic restores a consistent WAL snapshot and retains the latest history", async () => {
  const root = mkdtempSync(join(tmpdir(), "history-"));
  const env = { RESTIC_REPOSITORY: join(root, "repository"), RESTIC_PASSWORD: crypto.randomUUID() };
  function restic(...args: string[]) {
    const result = Bun.spawnSync([Bun.which("restic")!, "--no-cache", ...args], { env });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  }
  try {
    const source = join(root, "live.db");
    using live = new Database(source);
    initDb(live);
    live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    live.exec("INSERT INTO events(source,type,title,raw_data) VALUES ('manual','note','First','{}')");
    restic("init", "--repository-version", "2");
    let verifiedId: string | undefined;
    const first = await backupHistory(source, env, null, { onVerified: id => { verifiedId = id; } });
    if (first.skip) throw new Error("Unexpected deferral");
    expect(verifiedId).toBe(first.repositoryId);
    expect(first.verified).toBe(true);
    const state = { repositoryId: first.repositoryId, verifiedAt: Date.now() };
    live.exec("INSERT INTO events(source,type,title,raw_data) VALUES ('manual','note','Second','{}')");
    expect((await backupHistory(source, env, state)).verified).toBe(false);
    const snapshots = restic("snapshots", "--json");
    expect(JSON.parse(snapshots)).toContainEqual(expect.objectContaining({ tags: ["timeline-history"] }));
    expect(snapshots).not.toContain("timeline-history-pending");
    restic("restore", "latest", "--tag", "timeline-history", "--target", join(root, "restore"));
    using recovered = new Database(join(root, "restore/timeline.db"), { readonly: true });
    expect(recovered.query("SELECT title FROM events ORDER BY id").values()).toEqual([["First"], ["Second"]]);
    expect(recovered.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
    live.exec("CREATE TABLE sync_state(source TEXT)");
    await expect(backupHistory(source, env, state)).rejects.toThrow("schema");
    live.exec("DROP TABLE sync_state; DELETE FROM events");
    await expect(backupHistory(source, env, state)).rejects.toThrow("at least one event");
    expect(restic("snapshots", "--json")).toEqual(snapshots);
    expect(readdirSync(root).filter(entry => entry.startsWith(".history-backup-"))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(!sqlite)("history reads wait for locks and failed checks preserve backups without leaking tool output", async () => {
  const root = mkdtempSync(join(tmpdir(), "history-check-"));
  const path = process.env.PATH;
  try {
    const source = join(root, "live.db");
    using db = new Database(":memory:");
    initDb(db);
    db.exec("INSERT INTO events(source,type,title,raw_data) VALUES ('manual','note','First','{}')");
    writeFileSync(source, db.serialize());
    // Ask each live SQLite connection for its effective timeout without holding a lock in CI.
    writeFileSync(join(root, "sqlite3"), `#!/bin/sh
case " $* " in
  *".backup "*) set -- "$@" ".once ../copy-timeout" "PRAGMA busy_timeout;" ;;
  *" -readonly "*) set -- "$@" ".once ../read-timeout" "PRAGMA busy_timeout;" ;;
esac
exec "${sqlite}" "$@"
`, { mode: 0o700 });
    writeFileSync(join(root, "restic"), `#!/bin/sh
echo "private diagnostic" >&2
case "$2" in
  cat) echo '{"version":2,"id":"${"a".repeat(64)}"}' ;;
  backup) echo '{"message_type":"summary","total_bytes_processed":'$(wc -c)',"snapshot_id":"${"b".repeat(64)}"}' ;;
  dump) echo truncated ;;
  tag|forget) touch ../expired ;;
  *) exit 1 ;;
esac`, { mode: 0o700 });
    process.env.PATH = root + ":" + path;
    const empty = join(root, "empty.db");
    writeFileSync(empty, "");
    await expect(backupHistory(empty, {})).rejects.toThrow("missing events table");
    const skip = { source: "backup-history", success: true, skipped: true, eventsAdded: 0, eventsUpdated: 0, durationMs: 0 };
    expect(await backupHistory(source, {}, null, { guard: async () => skip })).toEqual({ skip });
    for (const file of ["read-timeout", "copy-timeout"]) {
      expect((await Bun.file(join(root, file)).text()).trim()).toBe("30000");
    }
    let checks = 0;
    expect(await backupHistory(source, {}, null, { guard: async () => ++checks === 2 ? skip : null })).toEqual({ skip });
    await expect(backupHistory(source, {}, { repositoryId: "a".repeat(64), verifiedAt: 0 }))
      .rejects.toThrow(/^History restore verification failed. Older snapshots were kept\.$/);
    // A structurally valid index for the wrong column passes quick_check but fails recovery.
    db.exec("CREATE TABLE probe(a, b); INSERT INTO probe VALUES(1, 2); CREATE INDEX probe_idx ON probe(a)");
    const damaged = join(root, "damaged.db");
    const bytes = db.serialize();
    const index = bytes.indexOf("CREATE INDEX probe_idx ON probe(a)");
    expect(index).toBeGreaterThan(0);
    bytes.write("CREATE INDEX probe_idx ON probe(b)", index);
    writeFileSync(damaged, bytes);
    using reopened = new Database(damaged, { readonly: true });
    expect(reopened.query("PRAGMA quick_check").values()).toEqual([["ok"]]);
    await expect(backupHistory(damaged, {})).rejects.toThrow("SQLite integrity check");
    expect(readdirSync(root)).not.toContain("expired");
    expect(readdirSync(root).some(name => name.startsWith(".history-backup-"))).toBe(false);
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  }
});
