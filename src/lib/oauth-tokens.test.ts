import { describe, expect, test } from "bun:test";
import { Database } from "../db/sqlite";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getStoredSecret, secretsFilePath, setSecret, storedSecretNames } from "../config/secrets";
import { getAppStateDb, getSyncState, initAppStateDb, setSyncState } from "../db/app-state";
import { createTokenManager, deriveOAuthAuthStatus, migrateOAuthTokens, oauthRowsBlockingBackup } from "./oauth-tokens";

describe("deriveOAuthAuthStatus", () => {
  test("reports not-configured when client credentials are absent", () => {
    expect(deriveOAuthAuthStatus(false, null)).toBe("not-configured");
  });

  test("reports needs-reauth when tokens cannot be refreshed", () => {
    expect(deriveOAuthAuthStatus(true, null)).toBe("needs-reauth");
    expect(deriveOAuthAuthStatus(true, {
      access_token: "expired-token",
      expires_at: Date.now() - 1,
    })).toBe("needs-reauth");
  });

  test("reports connected when an expired access token has a refresh token", () => {
    expect(deriveOAuthAuthStatus(true, {
      access_token: "expired-token",
      refresh_token: "refresh-token",
      expires_at: Date.now() - 1,
    })).toBe("connected");
  });
});

describe("moving tokens out of app-state.db", () => {
  const quiet = { log: () => {}, warn: () => {} };
  /** Stored tokens without the grant_id they gain on the way in, which `stamped` checks. */
  const withoutGrant = (value: Record<string, unknown>) => {
    const { grant_id: _, ...rest } = value;
    return rest;
  };
  const stored = (name: string) => {
    const value = getStoredSecret(`oauth/${name}`)?.value;
    return value === undefined ? undefined : withoutGrant(JSON.parse(value));
  };
  /** Copies kept aside for a source, as stored: replaced tokens parsed, unreadable rows verbatim. */
  const kept = (key: string) =>
    storedSecretNames(`oauth/${key}.kept.`).map((name) => {
      const value = getStoredSecret(name)?.value ?? "";
      return name.includes(".kept.unreadable.") ? value : withoutGrant(JSON.parse(value));
    });
  const hour = 3_600_000;
  const now = Date.now();
  // Shaped like the real rows: refresh tokens, extra provider fields, a
  // non-expiring token, a short-lived one without a refresh token, and other
  // sources' state beside them.
  const rows = {
    monzo: { access_token: "test-monzo-access-0001", refresh_token: "test-monzo-refresh-0001", expires_at: now + 6 * hour, user_id: "user_0001" },
    trakt: { access_token: "test-trakt-access-0001", refresh_token: "test-trakt-refresh-0001", expires_at: now + 24 * hour },
    swarm: { access_token: "test-swarm-access-0001", expires_at: 0, non_expiring: true, backfill_complete: true },
    spotify: { access_token: "test-spotify-access-0001", refresh_token: "test-spotify-refresh-0001", expires_at: now - hour, account_name: "alice" },
    "google-health": { access_token: "test-health-access-0001", refresh_token: "test-health-refresh-0001", expires_at: now + hour, account_name: "alice" },
    thriva: { access_token: "test-thriva-jwt-0001", expires_at: now + 20 * hour },
  };

  function realisticDb() {
    const dir = mkdtempSync(join(tmpdir(), "oauth-migration-"));
    const db = new Database(join(dir, "app-state.db"));
    db.exec("PRAGMA journal_mode = WAL");
    initAppStateDb(db);
    for (const [key, tokens] of Object.entries(rows)) setSyncState(db, key, tokens);
    setSyncState(db, "discord-api", { cursors: { "1": "2" } });
    setSyncState(db, "jellyfin/retry/https://jellyfin.example.com", now + hour);
    return { db, dir };
  }

  /** Dates a row's last write, as an earlier build writing it then would. */
  function writtenAt(db: Database, key: string, offsetMs: number) {
    const at = new Date(Date.now() + offsetMs).toISOString().replace("T", " ").slice(0, 19);
    db.prepare("UPDATE sync_state SET updated_at = ? WHERE source = ?").run(at, key);
  }

  function withDb(test: (db: Database, dir: string) => void) {
    rmSync(secretsFilePath(), { force: true });
    const { db, dir } = realisticDb();
    try {
      test(db, dir);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(secretsFilePath(), { force: true });
    }
  }

  test("moves every token, keeps other state, and leaves no copy in the database or its backup", () => withDb((db, dir) => {
    expect(oauthRowsBlockingBackup(db)).toContain("google-health, monzo, spotify, swarm, thriva, trakt");
    migrateOAuthTokens(db, quiet);
    for (const [key, tokens] of Object.entries(rows)) {
      expect(stored(key)).toEqual(tokens);
      expect(JSON.parse(getStoredSecret(`oauth/${key}`)?.value ?? "{}").grant_id).toMatch(/^legacy-[0-9a-f]{32}$/);
      expect(kept(key)).toEqual([]);
      expect(getSyncState<unknown>(db, key)).toBeNull();
    }
    expect(getSyncState<unknown>(db, "discord-api")).toEqual({ cursors: { "1": "2" } });
    expect(getSyncState<unknown>(db, "jellyfin/retry/https://jellyfin.example.com")).toBe(now + hour);
    expect(oauthRowsBlockingBackup(db)).toBeNull();

    // What backup-app-state copies, and the live files.
    db.exec(`VACUUM INTO '${join(dir, "backup.db")}'`);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const file of ["backup.db", "app-state.db", "app-state.db-wal"]) {
      const bytes = readFileSync(join(dir, file));
      for (const tokens of Object.values(rows)) expect(bytes.includes(tokens.access_token)).toBe(false);
      expect(bytes.includes("refresh-0001")).toBe(false);
    }

    // Repeating it is a no-op.
    const before = readFileSync(secretsFilePath(), "utf8");
    migrateOAuthTokens(db, quiet);
    expect(readFileSync(secretsFilePath(), "utf8")).toBe(before);
  }));

  test("of two different copies the later write is used and the other kept, never dropped", () => withDb((db) => {
    // Refreshed by this build since the row was written.
    const refreshed = { ...rows.trakt, access_token: "test-trakt-access-0002", refresh_token: "test-trakt-refresh-0002" };
    writtenAt(db, "trakt", -hour);
    setSecret("oauth/trakt", JSON.stringify(refreshed));
    // Authorized again on a downgraded build after the store was written, with
    // an expiry that says nothing about which is newer.
    setSecret("oauth/swarm", JSON.stringify({ ...rows.swarm, access_token: "test-swarm-access-0000" }));
    writtenAt(db, "swarm", hour);
    // Cleared on a downgraded build after the store was written.
    setSecret("oauth/spotify", JSON.stringify(rows.spotify));
    db.prepare("UPDATE sync_state SET state = 'null' WHERE source = 'spotify'").run();
    writtenAt(db, "spotify", hour);

    // Written in the same second as the store's copy: unclear, so both are kept.
    setSecret("oauth/google-health", JSON.stringify({ ...rows["google-health"], access_token: "test-health-access-0000" }));
    writtenAt(db, "google-health", 0);

    const warnings: string[] = [];
    migrateOAuthTokens(db, { log: () => {}, warn: (message: string) => warnings.push(message) });

    expect(stored("google-health")).toEqual({ ...rows["google-health"], access_token: "test-health-access-0000" });
    expect(kept("google-health")).toEqual([rows["google-health"]]);
    expect(warnings).toContainEqual(expect.stringContaining("google-health OAuth tokens written in the same second"));
    for (const key of ["trakt", "swarm", "spotify"]) {
      expect(warnings).toContainEqual(expect.stringContaining(`different ${key} OAuth tokens; used the one written later`));
    }
    expect(warnings.join("\n")).not.toMatch(/test-[a-z-]+-(access|refresh|jwt)/);
    expect(stored("trakt")).toEqual(refreshed);
    expect(kept("trakt")).toEqual([rows.trakt]);
    expect(stored("swarm")).toEqual(rows.swarm);
    expect(kept("swarm")).toEqual([{ ...rows.swarm, access_token: "test-swarm-access-0000" }]);
    expect(stored("spotify")).toBeUndefined();
    expect(kept("spotify")).toEqual([rows.spotify]);
    for (const key of ["trakt", "swarm", "spotify"]) expect(getSyncState<unknown>(db, key)).toBeNull();
  }));

  test("tokens without a usable expiry move, and load as already expired", () => withDb((db) => {
    db.prepare("UPDATE sync_state SET state = ? WHERE source = 'thriva'").run(JSON.stringify({ access_token: "test-thriva-jwt-0002", expires_at: null }));
    migrateOAuthTokens(db, quiet);
    expect(getSyncState<unknown>(db, "thriva")).toBeNull();
    expect(kept("thriva")).toEqual([]);
    expect(createTokenManager("thriva").load()).toMatchObject({ access_token: "test-thriva-jwt-0002", expires_at: 0 });
  }));

  test("a row that isn't tokens is kept verbatim in the store, with a warning, so it blocks nothing", () => withDb((db) => {
    db.prepare("UPDATE sync_state SET state = ? WHERE source = 'thriva'").run("{not json");
    const warnings: string[] = [];
    migrateOAuthTokens(db, { log: () => {}, warn: (message: string) => warnings.push(message) });
    expect(stored("thriva")).toBeUndefined();
    expect(kept("thriva")).toEqual(["{not json"]);
    expect(getSyncState<unknown>(db, "thriva")).toBeNull();
    expect(warnings).toEqual([`[secrets] app-state.db's sync_state row "thriva" is not OAuth tokens; moved it as it was to oauth/thriva.kept.unreadable.*`]);
    expect(oauthRowsBlockingBackup(db)).toBeNull();
  }));

  test("a store that can't be written leaves every row in place and says why, without a value", () => withDb((db) => {
    setSecret("example", "x");
    chmodSync(secretsFilePath(), 0o644);
    const warnings: string[] = [];
    migrateOAuthTokens(db, { log: () => {}, warn: (message: string) => warnings.push(message) });
    chmodSync(secretsFilePath(), 0o600);
    expect(warnings).toHaveLength(6);
    for (const warning of warnings) expect(warning).toContain("chmod 600");
    for (const [key, tokens] of Object.entries(rows)) expect(getSyncState<unknown>(db, key)).toEqual(tokens);
    expect(warnings.join("\n")).not.toMatch(/test-[a-z-]+-(access|refresh|jwt)/);
  }));

  test("a move interrupted after writing the store finishes on the next pass, keeping nothing extra", () => withDb((db) => {
    const interrupted = new Proxy(db, {
      get(target, property) {
        if (property !== "prepare") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) =>
          sql.startsWith("DELETE FROM sync_state") ? { run: () => ({ changes: 0 }) } : target.prepare(sql);
      },
    });
    migrateOAuthTokens(interrupted, quiet);
    for (const key of Object.keys(rows)) expect(getSyncState<unknown>(db, key)).not.toBeNull();
    migrateOAuthTokens(db, quiet);
    for (const [key, tokens] of Object.entries(rows)) {
      expect(stored(key)).toEqual(tokens);
      expect(kept(key)).toEqual([]);
      expect(getSyncState<unknown>(db, key)).toBeNull();
    }
  }));

  test("a row time that isn't a real date reads as unknown and the store stays readable", () => withDb((db) => {
    db.prepare("UPDATE sync_state SET updated_at = '2026-99-99 00:00:00' WHERE source = 'trakt'").run();
    migrateOAuthTokens(db, quiet);
    expect(stored("trakt")).toMatchObject(rows.trakt);
    expect(createTokenManager("trakt").load()).toMatchObject(rows.trakt);
  }));

  test("a row that can't be deleted is kept once, however often the move is retried", () => withDb((db) => {
    db.prepare("UPDATE sync_state SET state = ? WHERE source = 'thriva'").run("{not json");
    const stubborn = new Proxy(db, {
      get(target, property) {
        if (property !== "prepare") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) =>
          sql.startsWith("DELETE FROM sync_state") ? { run: () => ({ changes: 0 }) } : target.prepare(sql);
      },
    });
    for (let i = 0; i < 3; i++) migrateOAuthTokens(stubborn, quiet);
    expect(kept("thriva")).toEqual(["{not json"]);
    expect(db.query("SELECT state FROM sync_state WHERE source = 'thriva'").get()).toEqual({ state: "{not json" });
  }));

  test("a refresh that lands between the copy and the delete is kept", () => withDb((db) => {
    const rotated = { ...rows["google-health"], access_token: "test-health-access-0002", refresh_token: "test-health-refresh-0002", expires_at: now + 2 * hour };
    let raced = false;
    // An earlier build's process refreshing google-health just before the move deletes its row.
    const racing = new Proxy(db, {
      get(target, property) {
        if (property !== "prepare") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (!raced && sql.startsWith("DELETE FROM sync_state WHERE source = ?")) {
            raced = true;
            setSyncState(target, "google-health", rotated);
            writtenAt(target, "google-health", hour);
          }
          return target.prepare(sql);
        };
      },
    });
    migrateOAuthTokens(racing, quiet);
    expect(raced).toBe(true);
    expect(stored("google-health")).toEqual(rotated);
    expect(kept("google-health")).toEqual([rows["google-health"]]);
    expect(getSyncState<unknown>(db, "google-health")).toBeNull();
  }));
});

describe("the token manager", () => {
  const appDb = getAppStateDb();
  const tokens = { access_token: "test-trakt-access-0001", refresh_token: "test-trakt-refresh-0001", expires_at: Date.now() + 3_600_000 };
  const cleanUp = () => {
    appDb.run("DELETE FROM sync_state WHERE source = 'trakt'");
    rmSync(secretsFilePath(), { force: true });
  };

  test("moves an earlier build's token on first use, and clearing leaves no copy anywhere", () => {
    cleanUp();
    try {
      setSyncState(appDb, "trakt", tokens);
      const manager = createTokenManager("trakt");
      expect(manager.load()).toMatchObject(tokens);
      expect(getSyncState<unknown>(appDb, "trakt")).toBeNull();

      setSecret("oauth/trakt.kept.replaced.2026-01-01T00:00:00.000Z.abcd1234", JSON.stringify(tokens));
      setSyncState(appDb, "trakt", tokens);
      manager.clear();
      expect(manager.load()).toBeNull();
      expect(getSyncState<unknown>(appDb, "trakt")).toBeNull();
      expect(storedSecretNames("oauth/trakt")).toEqual([]);
    } finally {
      cleanUp();
    }
  });

  test("a new grant saved while an earlier build's row is waiting is used, and the row kept", () => {
    cleanUp();
    try {
      setSyncState(appDb, "trakt", tokens);
      appDb.prepare("UPDATE sync_state SET updated_at = datetime('now', '-1 hour') WHERE source = 'trakt'").run();
      const manager = createTokenManager<typeof tokens & { grant_id?: string }>("trakt");
      const fresh = { ...tokens, access_token: "test-trakt-access-0009" };
      manager.save(fresh);
      expect(manager.load()).toMatchObject({ access_token: "test-trakt-access-0009" });
      expect(getSyncState<unknown>(appDb, "trakt")).toBeNull();
      expect(storedSecretNames("oauth/trakt.kept.").map((name) => JSON.parse(getStoredSecret(name)?.value ?? ""))).toEqual([
        { ...tokens, grant_id: expect.stringMatching(/^legacy-/) },
      ]);
    } finally {
      cleanUp();
    }
  });

  test("a refresh or an annotation applies only to the grant it came from", () => {
    cleanUp();
    try {
      const manager = createTokenManager<typeof tokens & { account_name?: string; grant_id?: string }>("trakt");
      const granted = manager.save(tokens);
      expect(manager.load()).toEqual(granted);
      expect(granted.grant_id).toEqual(expect.any(String));

      // A refresh of the current grant is stored and keeps its grant.
      const refreshed = { ...tokens, access_token: "test-trakt-access-0002" };
      expect(manager.replace(granted, refreshed)).toEqual({ ...refreshed, grant_id: granted.grant_id });
      // An annotation computed from the older copy adds to the refreshed one.
      manager.annotate(granted, { account_name: "alice" });
      expect(manager.load()).toEqual({ ...refreshed, grant_id: granted.grant_id, account_name: "alice" });

      // Authorized again while a refresh of the old grant was in flight: the new grant stays.
      const newer = { ...tokens, access_token: "test-trakt-access-0003" };
      manager.save(newer);
      expect(manager.replace(granted, { ...tokens, access_token: "test-trakt-access-0004" })).toBeNull();
      manager.annotate(granted, { account_name: "bob" });
      expect(manager.load()).toMatchObject({ access_token: "test-trakt-access-0003" });
      expect(manager.load()?.account_name).toBeUndefined();

      // Cleared while a refresh was in flight: it stays cleared.
      const current = manager.load();
      if (!current) throw new Error("expected the newer grant");
      manager.clear();
      expect(manager.replace(current, { ...tokens, access_token: "test-trakt-access-0005" })).toBeNull();
      expect(manager.load()).toBeNull();
    } finally {
      cleanUp();
    }
  });

  test("two grants an earlier build wrote are told apart", () => {
    cleanUp();
    try {
      const manager = createTokenManager<typeof tokens & { account_name?: string; grant_id?: string }>("trakt");
      setSyncState(appDb, "trakt", tokens);
      appDb.prepare("UPDATE sync_state SET updated_at = datetime('now', '-1 hour') WHERE source = 'trakt'").run();
      const first = manager.load();
      if (!first) throw new Error("expected the first grant");
      expect(first.grant_id).toMatch(/^legacy-/);

      // Authorized again on a downgraded build, later.
      const second = { ...tokens, access_token: "test-trakt-access-0010", refresh_token: "test-trakt-refresh-0010" };
      setSyncState(appDb, "trakt", second);
      appDb.prepare("UPDATE sync_state SET updated_at = datetime('now', '+1 hour') WHERE source = 'trakt'").run();
      expect(manager.load()).toMatchObject({ access_token: "test-trakt-access-0010" });

      // A refresh or a label from the first grant doesn't touch the second.
      expect(manager.replace(first, { ...tokens, access_token: "test-trakt-access-0011" })).toBeNull();
      manager.annotate(first, { account_name: "alice" });
      expect(manager.load()).toMatchObject({ access_token: "test-trakt-access-0010" });
      expect(manager.load()?.account_name).toBeUndefined();
    } finally {
      cleanUp();
    }
  });

  test("an annotation keeps the tokens' write time", () => {
    cleanUp();
    try {
      const manager = createTokenManager<typeof tokens & { account_name?: string }>("trakt");
      const granted = manager.save(tokens);
      const before = getStoredSecret("oauth/trakt")?.updatedAt;
      manager.annotate(granted, { account_name: "alice" });
      expect(getStoredSecret("oauth/trakt")?.updatedAt).toBe(before);
    } finally {
      cleanUp();
    }
  });

  test("refreshes of one grant run one at a time, and a later one reuses the first's result", async () => {
    cleanUp();
    try {
      const manager = createTokenManager<typeof tokens & { grant_id?: string }>("trakt");
      const granted = manager.save(tokens);
      let calls = 0;
      const refresh = async (current: typeof granted) => {
        calls++;
        await Bun.sleep(50);
        const stored = manager.replace(current, { ...current, access_token: `test-trakt-access-r${calls}` });
        if (!stored) throw new Error("expected the refresh to be stored");
        return stored;
      };
      const [a, b] = await Promise.all([manager.refreshing(granted, refresh), manager.refreshing(granted, refresh)]);
      expect(calls).toBe(1);
      expect(a.access_token).toBe("test-trakt-access-r1");
      expect(b.access_token).toBe("test-trakt-access-r1");
    } finally {
      cleanUp();
    }
  });

  test("writers in separate processes don't lose each other's writes", async () => {
    cleanUp();
    try {
      const script = (writer: number) =>
        `const { setSecret } = await import(${JSON.stringify(join(import.meta.dir, "../config/secrets.ts"))});` +
        `for (let i = 0; i < 25; i++) setSecret("writer-${writer}-" + i, "value");`;
      const writers = [0, 1, 2, 3].map((writer) =>
        Bun.spawn([process.execPath, "-e", script(writer)], { env: process.env, stderr: "pipe" }),
      );
      const codes = await Promise.all(writers.map((writer) => writer.exited));
      expect(codes).toEqual([0, 0, 0, 0]);
      for (let writer = 0; writer < 4; writer++) {
        for (let i = 0; i < 25; i++) expect(getStoredSecret(`writer-${writer}-${i}`)?.value).toBe("value");
      }
    } finally {
      cleanUp();
    }
  });
});
