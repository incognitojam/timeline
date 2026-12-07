import { beforeEach, describe, expect, test } from "bun:test";
import type { InboxSourceConfig } from "../config";
import { initAppStateDb } from "../db/app-state";
import { Database } from "../db/sqlite";
import {
  importTomlInboxSourcesOnce,
  INBOX_SOURCES_IMPORTED_KEY,
  inboxSourcesImported,
  listInboxSourceRows,
  resolveInboxSources,
} from "./sources-store";

// As @iarna/toml parses them, including a key Timeline doesn't know and a token-named source.
const TOML_SOURCES: Record<string, InboxSourceConfig> = {
  "phone-calls": { type: "local", local: "/srv/inbox/calls", parser: "sms-backup-restore", account: "personal", patterns: ["*.xml"] },
  google: { type: "local", local: "google", parser: "google-takeout", patterns: ["*.zip"], enabled: false },
  drive: { type: "rclone", remote: "gdrive:Exports", local: "drive", parser: "auto-detect", account: "me", custom: "kept" } as InboxSourceConfig,
};

function quietLogger() {
  const lines: string[] = [];
  return { lines, log: (line: string) => lines.push(line), warn: (line: string) => lines.push(`warn: ${line}`) };
}

describe("copying config.toml's sources", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    initAppStateDb(db);
  });

  test("until the copy, the TOML sources are in force", () => {
    expect(inboxSourcesImported(db)).toBe(false);
    expect(resolveInboxSources(db, TOML_SOURCES)).toBe(TOML_SOURCES);
  });

  test("copies every source exactly, once", () => {
    const logger = quietLogger();
    expect(importTomlInboxSourcesOnce(db, TOML_SOURCES, logger)).toEqual({ imported: 3, ignoredTomlSections: false });
    expect(resolveInboxSources(db, {})).toEqual(TOML_SOURCES);
    expect(listInboxSourceRows(db).map((row) => row.name)).toEqual(["drive", "google", "phone-calls"]);

    // Later starts copy nothing and warn that the sections are ignored.
    expect(importTomlInboxSourcesOnce(db, { ...TOML_SOURCES, extra: TOML_SOURCES.google }, logger))
      .toEqual({ imported: 0, ignoredTomlSections: true });
    expect(Object.keys(resolveInboxSources(db, TOML_SOURCES))).not.toContain("extra");
    expect(logger.lines.at(-1)).toStartWith("warn: WARNING: config.toml still contains [inbox.sources.*]");
  });

  test("deleting every source doesn't bring the TOML ones back", () => {
    importTomlInboxSourcesOnce(db, TOML_SOURCES, quietLogger());
    db.run("DELETE FROM inbox_sources");
    expect(importTomlInboxSourcesOnce(db, TOML_SOURCES, quietLogger())).toEqual({ imported: 0, ignoredTomlSections: true });
    expect(resolveInboxSources(db, TOML_SOURCES)).toEqual({});
  });

  test("with no TOML sources, the copy still happens, so sources added later stay in force", () => {
    expect(importTomlInboxSourcesOnce(db, {}, quietLogger())).toEqual({ imported: 0, ignoredTomlSections: false });
    expect(inboxSourcesImported(db)).toBe(true);
  });

  test("a copy that fails leaves no rows and no marker, so the TOML sources stay in force and the next start retries", () => {
    db.run(`CREATE TRIGGER fail_marker BEFORE INSERT ON app_settings WHEN NEW.key = '${INBOX_SOURCES_IMPORTED_KEY}'
            BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => importTomlInboxSourcesOnce(db, TOML_SOURCES, quietLogger())).toThrow("disk full");
    expect(listInboxSourceRows(db)).toEqual([]);
    expect(resolveInboxSources(db, TOML_SOURCES)).toBe(TOML_SOURCES);

    db.run("DROP TRIGGER fail_marker");
    expect(importTomlInboxSourcesOnce(db, TOML_SOURCES, quietLogger()).imported).toBe(3);
  });
});
