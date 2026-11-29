import { Database } from "../db/sqlite";
import { OAUTH_TOKEN_KEYS } from "../lib/oauth-tokens";

/** The sync_state rows dropped from backups: every token key, and retired ones an old install may still hold. */
export const STRIPPED_SYNC_STATE_KEYS = [...OAUTH_TOKEN_KEYS, "fitbit"] as const;

/**
 * Snapshot app-state.db as file bytes with the OAuth token rows removed and no
 * trace of their values left anywhere in the file.
 *
 * The live database file is only ever opened read-only, and the rows are
 * deleted from an in-memory copy. Throws if a removed token value is still
 * present, such as quoted in an error message, or if another sync_state row
 * holds tokens under a key that isn't listed here.
 */
export function snapshotWithoutOAuthTokens(liveDbPath: string): Uint8Array {
  const live = new Database(liveDbPath, { readonly: true });
  let bytes: Uint8Array;
  try {
    // Includes pages still in the WAL.
    bytes = live.serialize();
  } finally {
    live.close();
  }
  // Mark the copy as a rollback-journal database: an in-memory one can't use WAL.
  bytes[18] = 1;
  bytes[19] = 1;

  const copy = Database.deserialize(bytes);
  const placeholders = STRIPPED_SYNC_STATE_KEYS.map(() => "?").join(", ");
  let needles: string[];
  let out: Uint8Array;
  try {
    const rows = copy
      .prepare(`SELECT state FROM sync_state WHERE source IN (${placeholders})`)
      .all(...STRIPPED_SYNC_STATE_KEYS) as { state: string }[];
    needles = rows.flatMap((row) => tokenValues(row.state));
    copy.prepare(`DELETE FROM sync_state WHERE source IN (${placeholders})`).run(...STRIPPED_SYNC_STATE_KEYS);
    const remaining = copy.query("SELECT source, state FROM sync_state ORDER BY source").all() as { source: string; state: string }[];
    const unlisted = remaining.filter((row) => holdsTokenFields(row.state)).map((row) => row.source);
    if (unlisted.length > 0) {
      throw new Error(`sync_state rows ${unlisted.join(", ")} hold OAuth tokens the backup doesn't remove; no backup was written`);
    }
    // Rewrites the database, so no free page keeps a deleted row.
    copy.exec("VACUUM");
    // A copy elsewhere, such as quoted in an error message, read back as SQLite decodes it.
    // The message names where, never the value, so the row can be found and cleared.
    const found = needles.length > 0 ? findAny(copy, needles) : null;
    if (found) throw new Error(`An OAuth token is still in the app-state backup copy, in ${found}; no backup was written`);
    out = copy.serialize();
  } finally {
    copy.close();
  }
  // And the file itself, for anything the delete left behind.
  const file = Buffer.from(out);
  if (needles.some((needle) => file.includes(needle))) {
    throw new Error("An OAuth token is still in the app-state backup file; no backup was written");
  }
  return out;
}

/** The table and column of the first value holding a needle, as stored or escaped, if any. */
function findAny(db: Database, needles: string[]): string | null {
  const forms = [...new Set(needles.flatMap((needle) => {
    const json = JSON.stringify(needle).slice(1, -1);
    return [needle, json, json.replaceAll("/", "\\/")];
  }))];
  const tables = db.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  for (const { name } of tables) {
    for (const row of db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).iterate() as Iterable<Record<string, unknown>>) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== "string" && !(value instanceof Uint8Array)) continue;
        const bytes = Buffer.from(value);
        if (forms.some((form) => bytes.includes(form))) return `${name}.${column}`;
      }
    }
  }
  return null;
}

/** Whether app-state's schema is in this database, read through a read-only connection. */
export function isAppStateDatabase(path: string): boolean {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sync_state'").get() !== null;
  } finally {
    db.close();
  }
}

/** Whether a sync_state row has an access_token or refresh_token member at any depth. */
function holdsTokenFields(state: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    return false;
  }
  const visit = (value: unknown): boolean =>
    !!value && typeof value === "object" &&
    Object.entries(value).some(([key, child]) => key === "access_token" || key === "refresh_token" || visit(child));
  return visit(parsed);
}

/**
 * The credential strings in a sync_state row, at any depth, or the whole row
 * if it isn't JSON. Values under 8 characters are skipped: no provider issues one,
 * and they would match unrelated text.
 */
function tokenValues(state: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    return state.length >= 8 ? [state] : [];
  }
  const found: string[] = [];
  const walk = (value: unknown, key: string) => {
    if (typeof value === "string") {
      if (/token|jwt|secret|cookie/i.test(key) && value.length >= 8) found.push(value);
    } else if (value && typeof value === "object") {
      for (const [childKey, child] of Object.entries(value)) walk(child, Array.isArray(value) ? key : childKey);
    }
  };
  walk(parsed, "");
  return found;
}
