import { Database } from "../db/sqlite";
import { OAUTH_TOKEN_KEYS } from "../lib/oauth-tokens";

/** The sync_state rows dropped from backups: every token key, and retired ones an old install may still hold. */
export const STRIPPED_SYNC_STATE_KEYS = [...OAUTH_TOKEN_KEYS, "fitbit"] as const;

/**
 * Snapshot app-state.db as file bytes with the OAuth token rows removed and no
 * trace of their values left anywhere in the file.
 *
 * The live database is only ever opened read-only, and the rows are deleted
 * from an in-memory copy, so no writable handle exists on any file. Throws if
 * a removed token value is still present, such as quoted in an error message.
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
    copy.exec("PRAGMA secure_delete = ON");
    const rows = copy
      .prepare(`SELECT state FROM sync_state WHERE source IN (${placeholders})`)
      .all(...STRIPPED_SYNC_STATE_KEYS) as { state: string }[];
    needles = rows.flatMap((row) => tokenValues(row.state));
    copy.prepare(`DELETE FROM sync_state WHERE source IN (${placeholders})`).run(...STRIPPED_SYNC_STATE_KEYS);
    // Rewrites the database, so no free page keeps a deleted row.
    copy.exec("VACUUM");
    out = copy.serialize();
  } finally {
    copy.close();
  }
  const file = Buffer.from(out);
  if (needles.flatMap(searchForms).some((form) => file.includes(form))) {
    // Most likely a token quoted in another table, such as an error message.
    throw new Error("An OAuth token is still in the app-state backup copy outside sync_state; no backup was written");
  }
  return out;
}

/**
 * What to search the file for: the token, its JSON-escaped form, and
 * overlapping 24-character pieces of each. SQLite splits a long value across
 * overflow pages; one part of a split copy keeps at least half of it, or a
 * whole page, and from 62 characters on that part holds a whole piece.
 */
function searchForms(token: string): string[] {
  const forms = new Set<string>();
  for (const form of new Set([token, JSON.stringify(token).slice(1, -1)])) {
    forms.add(form);
    if (form.length < 62) continue;
    for (let start = 0; start + 24 <= form.length; start += 8) forms.add(form.slice(start, start + 24));
  }
  return [...forms];
}

/**
 * The token strings in a sync_state row, at any depth, or the whole row if it
 * isn't JSON. Values under 8 characters are skipped: no provider issues one,
 * and they would match unrelated text.
 */
function tokenValues(state: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    return [state];
  }
  const found: string[] = [];
  const walk = (value: unknown, key: string) => {
    if (typeof value === "string") {
      if (/token/i.test(key) && value.length >= 8) found.push(value);
    } else if (value && typeof value === "object") {
      for (const [childKey, child] of Object.entries(value)) walk(child, Array.isArray(value) ? key : childKey);
    }
  };
  walk(parsed, "");
  return found;
}
