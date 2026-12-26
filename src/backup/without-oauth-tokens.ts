import { DISCORD_SUBSCRIPTIONS_KEY } from "../platforms/discord/shared/subscription";
import { gmailCache } from "../platforms/google/gmail/shared/preview";
import { Database } from "../db/sqlite";
import { OAUTH_TOKEN_KEYS } from "../lib/oauth-tokens";

/** Omit credentials, private mail previews and active Discord deliveries from backups. */
export const STRIPPED_SYNC_STATE_KEYS = [...OAUTH_TOKEN_KEYS, "fitbit", gmailCache, DISCORD_SUBSCRIPTIONS_KEY] as const;

/** Whether a database has app-state's schema, which holds the token rows. */
export function hasAppStateSchema(db: Database): boolean {
  // Any kind of entry: a view of that name has the rows too, and the delete then fails closed.
  return db.query("SELECT 1 FROM sqlite_schema WHERE name = 'sync_state' COLLATE NOCASE").get() !== null;
}

/**
 * A serialized app-state database with the OAuth token rows removed and no
 * trace of their values left anywhere in it. It works on bytes and opens no
 * file. Throws if a removed token value is still present, such as quoted in
 * an error message, or if another sync_state row holds tokens under a key
 * that isn't listed here.
 */
export function withoutOAuthTokens(serialized: Uint8Array): Uint8Array {
  // Mark the copy as a rollback-journal database: an in-memory one can't use WAL.
  const bytes = serialized.slice();
  bytes[18] = 1;
  bytes[19] = 1;

  const copy = Database.deserialize(bytes);
  const placeholders = STRIPPED_SYNC_STATE_KEYS.map(() => "?").join(", ");
  let needles: { source: string; value: string }[];
  let out: Uint8Array;
  try {
    // As text, so a row stored as a BLOB is read the same way.
    const rows = copy
      .prepare(`SELECT source, CAST(state AS TEXT) AS state FROM sync_state WHERE source IN (${placeholders})`)
      .all(...STRIPPED_SYNC_STATE_KEYS) as { source: string; state: string }[];
    needles = rows.flatMap((row) => tokenValues(row.state).map((value) => ({ source: row.source, value })));
    copy.prepare(`DELETE FROM sync_state WHERE source IN (${placeholders})`).run(...STRIPPED_SYNC_STATE_KEYS);
    const remaining = copy.query("SELECT source, CAST(state AS TEXT) AS state FROM sync_state ORDER BY source").all() as { source: string; state: string }[];
    // Counted, not named: an unlisted row's name could itself be a token.
    const unlisted = remaining.filter((row) => holdsTokenFields(row.state)).length;
    if (unlisted > 0) {
      throw new Error(`OAuth tokens are in ${unlisted} sync_state row(s) the backup doesn't remove; no backup was written`);
    }
    // Rewrites the database, so no free page keeps a deleted row.
    copy.exec("VACUUM");
    // A copy elsewhere, such as quoted in an error message, read back as SQLite decodes it.
    // The message names where, never the value, so the row can be found and cleared.
    const found = needles.length > 0 ? findAny(copy, needles) : null;
    if (found) {
      throw new Error(`An OAuth token for ${found.source} is still in the app-state backup copy, in ${found.location}; no backup was written`);
    }
    out = copy.serialize();
  } finally {
    copy.close();
  }
  // And the file itself, for anything the delete left behind.
  const file = Buffer.from(out);
  if (needles.some((needle) => file.includes(needle.value))) {
    throw new Error("An OAuth token is still in the app-state backup file; no backup was written");
  }
  return out;
}

/** Where the first value holding a needle is, as stored or escaped, and whose token it is. */
function findAny(db: Database, needles: { source: string; value: string }[]): { source: string; location: string } | null {
  const forms = needles.flatMap(({ source, value }) => {
    const json = JSON.stringify(value).slice(1, -1);
    return [...new Set([value, json, json.replaceAll("/", "\\/")])].map((form) => ({ source, form }));
  });
  const allForms = forms.map(({ form }) => form);
  const tables = db.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as { name: string }[];
  for (const { name } of tables) {
    for (const row of db.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`).iterate() as Iterable<Record<string, unknown>>) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== "string" && !(value instanceof Uint8Array)) continue;
        const bytes = Buffer.from(value);
        const hit = forms.find(({ form }) => bytes.includes(form));
        if (hit) return { source: hit.source, location: label(`${name}.${column}`, allForms, "a table") };
      }
    }
  }
  return null;
}

/** A schema name for an error message, unless it contains a token. */
function label(name: string, tokens: string[], otherwise: string): string {
  return tokens.some((token) => name.includes(token)) ? otherwise : name;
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
