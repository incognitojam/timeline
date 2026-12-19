import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getSyncState, initAppStateDb, setSyncState } from "../db/app-state";
import { initDb } from "../db/schema";
import { Database } from "../db/sqlite";
import { backupDatabase } from "../sync/sources/backup";
import { seed } from "../testing/seed";
import { BackupOffsiteStore } from "./offsite-store";

const root = mkdtempSync(join(tmpdir(), "recover-"));
const key = randomBytes(32);
const token = "synthetic-refresh-token";
let timeline: string;
let appState: string;
let encrypted: string;

async function snapshot(prefix: string) {
  const dbPath = join(root, `${prefix}.db`);
  const result = await backupDatabase({ dbPath, prefix, destination: join(root, "snapshots"), keepCount: 1 });
  if (!result.backupPath) throw new Error(result.error);
  return result.backupPath;
}

beforeAll(async () => {
  using events = new Database(join(root, "timeline.db"));
  initDb(events);
  events.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  events.exec("INSERT INTO events (source, type, title, raw_data) VALUES ('manual', 'note', 'Synthetic note', '{}')");
  timeline = await snapshot("timeline");

  using state = new Database(join(root, "app-state.db"));
  state.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  seed(state, () => {
    initAppStateDb(state);
    setSyncState(state, "github", { cursor: 42 });
    setSyncState(state, "trakt", { refresh_token: token });
  });
  expect(readFileSync(join(root, "app-state.db-wal")).includes(token)).toBe(true);
  appState = await snapshot("app-state");

  const store = new BackupOffsiteStore({
    write: (name, data) => Bun.write(join(root, basename(name)), data),
    list: async () => ({}),
    delete: async () => {},
  }, key);
  const upload = await store.upload("app-state", appState);
  encrypted = join(root, basename(upload.key));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function recover(out: string, args: string[], secret = "") {
  const run = Bun.spawnSync([process.execPath, "src/backup/recover.ts", "--out", out, ...args], {
    env: { ...process.env, BACKUP_ENCRYPTION_KEY: secret },
  });
  const log = run.stdout.toString() + run.stderr.toString();
  for (const value of [root, token, secret]) {
    if (value) expect(log.includes(value)).toBe(false);
  }
  return run.exitCode;
}

test("recovers local snapshots together without overwriting an existing destination", () => {
  const out = join(root, "local");
  const args = ["--timeline", timeline, "--app-state", appState];
  expect(recover(out, args)).toBe(0);
  expect(readdirSync(out).sort()).toEqual(["app-state.db", "timeline.db"]);
  expect(statSync(out).mode & 0o777).toBe(0o700);
  for (const name of ["timeline.db", "app-state.db"]) expect(statSync(join(out, name)).mode & 0o777).toBe(0o600);
  using events = new Database(join(out, "timeline.db"), { readonly: true });
  expect(events.query("SELECT title FROM events").get()).toEqual({ title: "Synthetic note" });
  writeFileSync(join(out, "app-state.db"), "keep");
  expect(recover(out, args)).not.toBe(0);
  expect(readFileSync(join(out, "app-state.db"), "utf8")).toBe("keep");
});

test("recovers a downloaded object alone, preserving WAL data and excluding OAuth tokens", () => {
  const out = join(root, "offsite");
  expect(recover(out, ["--app-state", encrypted], key.toString("base64"))).toBe(0);
  expect(readdirSync(out)).toEqual(["app-state.db"]);
  const path = join(out, "app-state.db");
  expect(readFileSync(path).equals(readFileSync(appState))).toBe(true);
  using state = new Database(path, { readonly: true });
  expect(getSyncState<{ cursor: number }>(state, "github")).toEqual({ cursor: 42 });
  expect(getSyncState(state, "trakt")).toBeNull();
});

function reject(args: string[], secret = "") {
  const out = join(root, crypto.randomUUID());
  expect(recover(out, args, secret)).not.toBe(0);
  expect(existsSync(out)).toBe(false);
}

test("rejects missing, misidentified and truncated snapshots without publishing a partial pair", () => {
  reject([]);
  reject(["--timeline", appState, "--timeline", timeline]);
  reject(["--out", join(root, "other"), "--app-state", appState]);
  reject(["--timeline", appState]);
  reject(["--app-state", timeline]);
  const truncated = join(root, "truncated.db");
  writeFileSync(truncated, readFileSync(appState).subarray(0, 4096));
  reject(["--timeline", truncated, "--app-state", appState]);
});

test("rejects linked inputs and a detached WAL database even without adjacent sidecars", () => {
  const alias = join(root, "alias.db");
  const standalone = join(root, "standalone.db");
  copyFileSync(timeline, standalone);
  linkSync(standalone, alias);
  reject(["--timeline", alias]);

  const live = join(root, "live.db");
  copyFileSync(timeline, live);
  using db = new Database(live);
  db.exec("PRAGMA journal_mode = WAL; UPDATE events SET title = 'Newer note'");
  const detached = join(root, "detached.db");
  copyFileSync(live, detached);
  reject(["--timeline", detached]);
});

test("rejects a readable snapshot whose freelist count is inconsistent", () => {
  const path = join(root, "inconsistent.db");
  const bytes = readFileSync(appState);
  // The vacuumed snapshot has no free pages. Claim one in its SQLite header.
  bytes.writeUInt32BE(1, 36);
  writeFileSync(path, bytes);
  using db = Database.deserialize(bytes);
  expect(getSyncState<{ cursor: number }>(db, "github")).toEqual({ cursor: 42 });
  expect(db.query("PRAGMA integrity_check").get()).not.toEqual({ integrity_check: "ok" });
  reject(["--app-state", path]);
});

test.each(["-wal", "-shm", "-journal"])("refuses a snapshot with a %s sidecar and leaves it untouched", (suffix) => {
  const path = join(root, `snapshot${suffix}.db`);
  copyFileSync(timeline, path);
  writeFileSync(path + suffix, "untouched");
  reject(["--timeline", path]);
  expect(readFileSync(path + suffix, "utf8")).toBe("untouched");
});

test("rejects a missing or wrong key and damaged ciphertext", async () => {
  reject(["--app-state", encrypted]);
  reject(["--app-state", encrypted], randomBytes(32).toString("base64"));
  const damaged = join(root, "damaged", basename(encrypted));
  const bytes = readFileSync(encrypted);
  bytes[bytes.length - 1] ^= 1;
  await Bun.write(damaged, bytes);
  reject(["--app-state", damaged], key.toString("base64"));
});
