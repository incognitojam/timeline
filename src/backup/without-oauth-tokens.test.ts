import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getAppStateDb, getSyncState, initAppStateDb, setSyncState } from "../db/app-state";
import { Database } from "../db/sqlite";
import { backupDatabase } from "../sync/sources/backup";
import { backupAppStateSyncSource } from "../sync/sources/backup-app-state";
import { hasAppStateSchema, withoutOAuthTokens } from "./without-oauth-tokens";

/** What backupDatabase does with app-state: serialize through a read-only connection, then strip. */
function snapshotWithoutOAuthTokens(path: string): Uint8Array {
  const db = new Database(path, { readonly: true });
  try {
    return withoutOAuthTokens(db.serialize());
  } finally {
    db.close();
  }
}

const stillPresent = (source: string) =>
  `An OAuth token for ${source} is still in the app-state backup copy, in sync_log.error; no backup was written`;
const STILL_PRESENT = "is still in the app-state backup copy, in sync_log.error; no backup was written";

let root: string;
const tokens: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backup-without-tokens-"));
  tokens.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const holds = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(text);

// Written out rather than taken from the code, so a key dropped there fails here.
const TOKEN_ROWS = ["monzo", "trakt", "swarm", "spotify", "google-health", "thriva", "fitbit"];

/** Synthetic tokens for every row that holds them, the retired fitbit included. */
function plantTokens(db: Database) {
  for (const key of TOKEN_ROWS) {
    const access = `test-access-${key}-${crypto.randomUUID()}`;
    const refresh = `test-refresh-${key}-${crypto.randomUUID()}`;
    tokens.push(access, refresh);
    setSyncState(db, key, { access_token: access, refresh_token: refresh, expires_at: Date.now() + 3_600_000 });
  }
}

/** A WAL-mode app-state database, left with its writes uncheckpointed in the WAL. */
function liveDatabase(): { path: string; db: Database } {
  const path = join(root, "app-state.db");
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  initAppStateDb(db);
  return { path, db };
}

describe("snapshotWithoutOAuthTokens", () => {
  test("drops every token row, leaves no token bytes, and keeps the rest", () => {
    const { path, db } = liveDatabase();
    try {
      plantTokens(db);
      setSyncState(db, "github", { events_etag: "W/\"test-etag\"" });
      expect(readFileSync(`${path}-wal`).includes(tokens[0])).toBe(true);
      const before = { db: sha256(path), wal: sha256(`${path}-wal`) };

      const bytes = snapshotWithoutOAuthTokens(path);

      for (const token of tokens) expect(holds(bytes, token)).toBe(false);
      const copy = Database.deserialize(bytes);
      try {
        for (const key of TOKEN_ROWS) expect(getSyncState(copy, key)).toBeNull();
        expect(getSyncState<{ events_etag: string }>(copy, "github")).toEqual({ events_etag: "W/\"test-etag\"" });
        expect(copy.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        copy.close();
      }

      // The live database is read, never written: same bytes, its tokens still there, nothing new beside it.
      expect({ db: sha256(path), wal: sha256(`${path}-wal`) }).toEqual(before);
      for (const key of TOKEN_ROWS) expect(getSyncState(db, key)).not.toBeNull();
      expect(readdirSync(root).sort()).toEqual(["app-state.db", "app-state.db-shm", "app-state.db-wal"]);
    } finally {
      db.close();
    }
  });

  test("backing up leaves a WAL that no connection holds open as it was", async () => {
    // As a crash leaves it: a writable open would checkpoint this WAL into the file and delete it.
    const { path, db } = liveDatabase();
    const crashed = join(root, "crashed");
    mkdirSync(crashed);
    try {
      plantTokens(db);
      for (const suffix of ["", "-wal"]) copyFileSync(`${path}${suffix}`, join(crashed, `app-state.db${suffix}`));
    } finally {
      db.close();
    }
    const left = join(crashed, "app-state.db");
    const before = { db: sha256(left), wal: sha256(`${left}-wal`) };

    const result = await backupDatabase({ dbPath: left, destination: join(root, "out"), prefix: "app-state", keepCount: 1 });

    expect(result.error).toBeUndefined();
    const backup = readFileSync(result.backupPath!);
    for (const token of tokens) expect(backup.includes(token)).toBe(false);
    expect({ db: sha256(left), wal: sha256(`${left}-wal`) }).toEqual(before);
  });

  test("a refusal never repeats a token, even one used as a row's name", () => {
    const { path, db } = liveDatabase();
    try {
      const token = "test-access-as-a-name";
      setSyncState(db, token, { access_token: token });
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(
        "OAuth tokens are in 1 sync_state row(s) the backup doesn't remove; no backup was written",
      );
    } finally {
      db.close();
    }
  });

  test("a sync_state view is treated as app-state, and fails rather than copy its rows", async () => {
    const { path, db } = liveDatabase();
    try {
      setSyncState(db, "monzo", { access_token: "test-access-view-monzo", refresh_token: "test-refresh-view-monzo", expires_at: 0 });
      db.exec("ALTER TABLE sync_state RENAME TO real_state; CREATE VIEW sync_state AS SELECT * FROM real_state");
      const result = await backupDatabase({ dbPath: path, destination: join(root, "out"), prefix: "timeline", keepCount: 1 });
      expect(result.error).toBe("cannot modify sync_state because it is a view");
      expect(readdirSync(join(root, "out"))).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("recognises app-state whatever the case of its table name", () => {
    const { path, db } = liveDatabase();
    try {
      setSyncState(db, "monzo", { access_token: "test-access-case-monzo", refresh_token: "test-refresh-case-monzo", expires_at: 0 });
      db.exec("ALTER TABLE sync_state RENAME TO renamed_state");
      db.exec("ALTER TABLE renamed_state RENAME TO Sync_State");
      expect(hasAppStateSchema(db)).toBe(true);
      expect(holds(snapshotWithoutOAuthTokens(path), "test-access-case-monzo")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("refuses a sync_state row holding tokens under a key it doesn't know", () => {
    const { path, db } = liveDatabase();
    try {
      setSyncState(db, "strava", { access_token: "test-access-strava", refresh_token: "test-refresh-strava", expires_at: 0 });
      setSyncState(db, "cursor", { fields: ["access_token", "refresh_token"], note: 'the "access_token" field' });
      setSyncState(db, "nested", { auth: { refresh_token: "test-refresh-nested" } });
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(
        "OAuth tokens are in 2 sync_state row(s) the backup doesn't remove; no backup was written",
      );
      db.exec("DELETE FROM sync_state WHERE source IN ('nested', 'strava')");
      expect(() => snapshotWithoutOAuthTokens(path)).not.toThrow();

      // Stored as a BLOB, it is still read as JSON.
      db.prepare("INSERT INTO sync_state (source, state) VALUES ('blob', ?)").run(Buffer.from('{"access_token":"test-access-blob"}'));
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(
        "OAuth tokens are in 1 sync_state row(s) the backup doesn't remove; no backup was written",
      );
    } finally {
      db.close();
    }
  });

  // Longer than a page, so SQLite splits each copy across overflow pages.
  const longToken = `test-refresh-"quoted"-${"0123456789abcdef".repeat(600)}`;
  const shortToken = 'test-"quoted"-refresh';
  const leaks: [string, string, string][] = [
    ["split across pages", longToken, `refresh failed for ${longToken}`],
    ["split and JSON-escaped", longToken, JSON.stringify({ body: `{"refresh_token":"${longToken}"}` })],
    ["JSON-escaped", shortToken, JSON.stringify({ body: `{"refresh_token":"${shortToken}"}` })],
  ];
  for (const [kind, token, error] of leaks) {
    test(`a token copied into another table, ${kind}, fails the snapshot`, () => {
      const { path, db } = liveDatabase();
      try {
        setSyncState(db, "trakt", { access_token: "test-access-trakt", refresh_token: token, expires_at: 0 });
        db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('trakt', 0, ?)").run(error);
        expect(() => snapshotWithoutOAuthTokens(path)).toThrow(STILL_PRESENT);
      } finally {
        db.close();
      }
    });
  }

  test("a short token split across pages is found, and a shared JWT header alone isn't a match", () => {
    const { path, db } = liveDatabase();
    try {
      const header = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
      const jwt = `${header}.eyJzdWIiOiJ0ZXN0LXRocml2YSJ9.test-signature-abc`;
      const short = "test-access-35-chars-abcdefghijklmn";
      setSyncState(db, "thriva", { access_token: jwt, expires_at: 0 });
      setSyncState(db, "trakt", { access_token: short, refresh_token: "test-refresh-trakt", expires_at: 0 });
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('thriva', 0, ?)").run(`bad token ${header}`);
      expect(() => snapshotWithoutOAuthTokens(path)).not.toThrow();

      // A row whose copy of the token SQLite splits across two pages.
      const insert = db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('trakt', 0, ?)");
      // A row over a page keeps only its first ~489 bytes on the leaf page, so the split falls near there.
      const split = Array.from({ length: 200 }, (_, i) => `${"e".repeat(380 + i)}${short}${"f".repeat(4_000)}`).find((error) => {
        const bytes = db.serialize();
        bytes[18] = bytes[19] = 1;
        const probe = Database.deserialize(bytes);
        try {
          probe.prepare("DELETE FROM sync_state").run();
          probe.prepare("INSERT INTO sync_log (source, success, error) VALUES ('trakt', 0, ?)").run(error);
          probe.exec("VACUUM");
          return !Buffer.from(probe.serialize()).includes(short);
        } finally {
          probe.close();
        }
      });
      expect(split).toBeDefined();
      insert.run(split!);
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(STILL_PRESENT);
    } finally {
      db.close();
    }
  }, 30_000);

  test("finds a token written with escaped slashes, and ignores short values such as a token type", () => {
    const { path, db } = liveDatabase();
    try {
      setSyncState(db, "google-health", { access_token: "test-access", refresh_token: "test-refresh//with/slashes", token_type: "Bearer", expires_at: 0 });
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('google-health', 0, 'Authorization: Bearer was refused')").run();
      expect(() => snapshotWithoutOAuthTokens(path)).not.toThrow();
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('google-health', 0, ?)").run('{"refresh_token":"test-refresh\\/\\/with\\/slashes"}');
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(STILL_PRESENT);
    } finally {
      db.close();
    }
  });

  test("finds tokens nested in a row, and checks a row that isn't JSON verbatim", () => {
    const { path, db } = liveDatabase();
    try {
      setSyncState(db, "google-health", { tokens: { refresh_token: "test-nested-refresh-token" }, account_name: "Test" });
      db.prepare("INSERT INTO sync_state (source, state) VALUES ('thriva', ?)").run("test-unparsed-thriva-token");
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('google-health', 0, 'test-nested-refresh-token')").run();
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(STILL_PRESENT);

      db.exec("DELETE FROM sync_log");
      setSyncState(db, "monzo", { jwt: "test-monzo-session-jwt" });
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('monzo', 0, 'test-monzo-session-jwt')").run();
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(STILL_PRESENT);
      db.exec("DELETE FROM sync_log");
      setSyncState(db, "monzo", { session_cookie: "test-monzo-session-cookie" });
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('monzo', 0, 'test-monzo-session-cookie')").run();
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(STILL_PRESENT);
      db.prepare("UPDATE sync_state SET state = '' WHERE source = 'monzo'").run();

      db.exec("DELETE FROM sync_log");
      expect(holds(snapshotWithoutOAuthTokens(path), "test-unparsed-thriva-token")).toBe(false);
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('thriva', 0, 'test-unparsed-thriva-token')").run();
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(stillPresent("thriva"));

      // A row stored as a BLOB is read as text.
      db.exec("DELETE FROM sync_log");
      db.prepare("UPDATE sync_state SET state = ? WHERE source = 'thriva'")
        .run(Buffer.from(JSON.stringify({ access_token: "test-access-blob-thriva" })));
      db.prepare("INSERT INTO sync_log (source, success, error) VALUES ('thriva', 0, 'test-access-blob-thriva')").run();
      expect(() => snapshotWithoutOAuthTokens(path)).toThrow(stillPresent("thriva"));
    } finally {
      db.close();
    }
  });
});

describe("backup-app-state", () => {
  // The source backs up this test run's own app-state.db.
  let destination: string;
  beforeEach(() => {
    destination = join(root, "nas");
    plantTokens(getAppStateDb());
  });
  afterEach(() => {
    const db = getAppStateDb();
    for (const key of TOKEN_ROWS) db.prepare("DELETE FROM sync_state WHERE source = ?").run(key);
    db.exec("DELETE FROM sync_log WHERE error LIKE '%test-refresh-%'");
  });
  const run = () => backupAppStateSyncSource.sync({ config: { sources: { "backup-app-state": { destination } } } } as never);

  test("writes only the stripped copy, and never replaces or follows a link at its name", async () => {
    mkdirSync(destination);
    const target = join(root, "elsewhere.db");
    writeFileSync(target, "untouched");
    // Links at the names this run could pick.
    const links: string[] = [];
    for (let second = 0; second < 3; second++) {
      const stamp = new Date(Date.now() + second * 1000).toISOString().replace(/[:.]/g, "-").slice(0, 19);
      links.push(join(destination, `app-state-${stamp}.db`));
      symlinkSync(target, links.at(-1)!);
    }

    const refused = await run();

    expect(refused.error).toEndWith("already exists");
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(readdirSync(destination).sort()).toEqual(links.map((link) => basename(link)).sort());

    for (const link of links) rmSync(link);
    const result = await run();

    expect(result.error).toBeUndefined();
    const backup = readFileSync(result.metadata?.backupPath as string);
    for (const token of tokens) expect(backup.includes(token)).toBe(false);
    expect(readdirSync(destination).some((name) => name.endsWith(".partial"))).toBe(false);
    for (const key of TOKEN_ROWS) expect(getSyncState(getAppStateDb(), key)).not.toBeNull();
  });

  test("an app-state backup of a database without app-state's schema fails rather than copy it", async () => {
    const other = join(root, "other.db");
    const otherDb = new Database(other);
    otherDb.exec("CREATE TABLE events (id INTEGER PRIMARY KEY)");
    otherDb.close();
    const result = await backupDatabase({ dbPath: other, destination, prefix: "app-state", keepCount: 1 });
    expect(result.error).toBe(`${other} doesn't have app-state's schema`);
    expect(readdirSync(destination)).toEqual([]);
  });

  test("any backup of an app-state.db leaves the tokens out, whoever asks for it", async () => {
    const { path, db } = liveDatabase();
    const own: string[] = [];
    try {
      setSyncState(db, "monzo", { access_token: "test-access-direct-monzo", refresh_token: "test-refresh-direct-monzo", expires_at: 0 });
      own.push("test-access-direct-monzo", "test-refresh-direct-monzo");
      const result = await backupDatabase({ dbPath: path, destination, prefix: "app-state", keepCount: 1 });
      expect(result.error).toBeUndefined();
      for (const token of own) expect(readFileSync(result.backupPath!).includes(token)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("an app-state database under another name is still stripped", async () => {
    const { path, db } = liveDatabase();
    try {
      setSyncState(db, "monzo", { access_token: "test-access-alias-monzo", refresh_token: "test-refresh-alias-monzo", expires_at: 0 });
      const alias = join(root, "timeline.db");
      symlinkSync(path, alias);
      const result = await backupDatabase({ dbPath: alias, destination, prefix: "timeline", keepCount: 1 });
      expect(result.error).toBeUndefined();
      // The flag that keeps the timeline WAL checkpoint off app-state.
      expect(result.appState).toBe(true);
      const backup = readFileSync(result.backupPath!);
      expect(backup.includes("test-access-alias-monzo") || backup.includes("test-refresh-alias-monzo")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("pruning never deletes a link or directory, so no path to the database breaks", async () => {
    const { path, db } = liveDatabase();
    db.exec("PRAGMA journal_mode = DELETE");
    db.close();
    mkdirSync(destination);
    const real = join(root, "real.db");
    renameSync(path, real);
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    // Old-looking backup names that are a link to the database, a link to a directory, and a journal link.
    const managed = join(destination, "app-state-2020-01-01T00-00-00.db");
    symlinkSync(real, managed);
    symlinkSync(managed, path);
    symlinkSync(root, join(destination, "app-state-2020-01-02T00-00-00.db"));
    // A real old backup, pruned, whose journal is a link that must stay.
    writeFileSync(join(destination, "app-state-2020-01-03T00-00-00.db"), "old");
    utimesSync(join(destination, "app-state-2020-01-03T00-00-00.db"), new Date(2020, 0, 3), new Date(2020, 0, 3));
    symlinkSync(real, join(destination, "app-state-2020-01-03T00-00-00.db-journal"));

    const result = await backupDatabase({ dbPath: path, destination, prefix: "app-state", keepCount: 1 });

    expect(result.error).toBeUndefined();
    expect(readdirSync(destination).sort()).toEqual([
      "app-state-2020-01-01T00-00-00.db",
      "app-state-2020-01-02T00-00-00.db",
      "app-state-2020-01-03T00-00-00.db-journal",
      basename(result.backupPath!),
    ].sort());
    expect(readFileSync(path).subarray(0, 15).toString()).toBe("SQLite format 3");
  });

  test("backs up a database kept in the backup directory under a name pruning doesn't touch", async () => {
    const { path, db } = liveDatabase();
    db.close();
    const result = await backupDatabase({ dbPath: path, destination: root, prefix: "app-state", keepCount: 1 });
    expect(result.error).toBeUndefined();
    expect(readdirSync(root)).toContain("app-state.db");
  });

  test("refuses a database that resolves into the backup directory, deleting nothing", async () => {
    const { path, db } = liveDatabase();
    db.close();
    mkdirSync(destination);
    const inDestination = join(destination, "app-state-2020-01-01T00-00-00.db");
    renameSync(path, inDestination);
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    symlinkSync(inDestination, path);

    const result = await backupDatabase({ dbPath: path, destination, prefix: "app-state", keepCount: 1 });

    expect(result.error).toBe(`Backup directory ${destination} holds the database being backed up`);
    expect(readdirSync(destination)).toEqual(["app-state-2020-01-01T00-00-00.db"]);
  });

  test("fails, writing nothing, while a token is left elsewhere", async () => {
    getAppStateDb().prepare("INSERT INTO sync_log (source, success, error) VALUES ('trakt', 0, ?)").run(`HTTP 401 ${tokens[3]}`);

    const result = await run();

    expect(result.success).toBe(false);
    expect(result.error).toBe(stillPresent("trakt"));
    expect(readdirSync(destination)).toEqual([]);
  });
});
