/**
 * OAuth Token Storage Helpers
 *
 * Tokens live in the secret store (src/config/secrets.ts), so the app-state
 * database and its backups don't carry them. Earlier builds kept them in
 * app-state.db's sync_state, keyed by the same name, and a downgraded build
 * may write them there again: every load, save and clear first reconciles
 * that row into the store under the store's lock, and the service does so
 * for every key at start (migrateOAuthTokens).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { deleteSecret, getStoredSecret, secretsFilePath, setSecret, storedSecretNames, withStoreLock } from "../config/secrets";
import { Database } from "../db/sqlite";
import { getAppStateDb } from "../db/app-state";
import { isPlainJsonObject } from "../shared/guards";
import { OAUTH_TOKEN_KEYS, type OAuthTokenKey } from "../shared/oauth-token-keys";

export { OAUTH_TOKEN_KEYS, type OAuthTokenKey };

/**
 * Base interface for OAuth tokens.
 * Specific implementations may extend this with additional fields.
 */
export interface OAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  /** True for long-lived tokens that do not expire or support refresh. */
  non_expiring?: boolean;
  /** Set when a grant is stored and kept through its refreshes, to tell grants apart. */
  grant_id?: string;
}

export type OAuthAuthStatus = "connected" | "needs-reauth" | "not-configured";

/**
 * Report whether locally stored OAuth state can continue without interactive
 * authorization. This deliberately does not attempt a refresh or call a
 * provider: an expired access token remains connected when its refresh token
 * can renew it.
 */
export function deriveOAuthAuthStatus(
  hasClientCredentials: boolean,
  tokens: OAuthTokens | null
): OAuthAuthStatus {
  if (!hasClientCredentials) return "not-configured";
  if (!tokens || (!tokens.non_expiring && !tokens.refresh_token)) return "needs-reauth";
  return "connected";
}


function storeName(key: OAuthTokenKey): string {
  return `oauth/${key}`;
}

/**
 * Where a copy that lost a reconciliation, or a row that couldn't be read, is
 * kept, each under its own name, so none is discarded or overwritten unseen.
 */
function keptPrefix(key: OAuthTokenKey): string {
  return `oauth/${key}.kept.`;
}

/**
 * Keeps `value` aside under a name of its own, or finds it already kept:
 * archiving the same copy twice, as a retry after a failed row delete does,
 * adds nothing. Returns the name it is kept under.
 */
function keepCopy(key: OAuthTokenKey, reason: "replaced" | "unreadable", value: string, writtenAt: string): string {
  const existing = storedSecretNames(keptPrefix(key)).find((name) => getStoredSecret(name)?.value === value);
  if (existing) return existing;
  const taken = new Set(storedSecretNames(keptPrefix(key)));
  let name: string;
  do name = `${keptPrefix(key)}${reason}.${writtenAt}.${randomUUID()}`;
  while (taken.has(name));
  setSecret(name, value, { updatedAt: writtenAt });
  return name;
}

/** Tokens need an access token; a missing or unusable expiry reads as already expired, so they refresh. */
function isTokens(value: unknown): value is Record<string, unknown> & { access_token: string } {
  return isPlainJsonObject(value) && typeof value.access_token === "string" && value.access_token !== "";
}

function asTokens(value: Record<string, unknown> & { access_token: string }): OAuthTokens {
  const expiresAt = value.expires_at;
  return { ...value, expires_at: typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : 0 } as OAuthTokens;
}

function parseStored(key: OAuthTokenKey, value: string | undefined): OAuthTokens | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`The stored ${key} OAuth tokens are not valid JSON`);
  }
  if (!isTokens(parsed)) throw new Error(`The stored ${key} OAuth tokens are malformed`);
  return asTokens(parsed);
}

/** sync_state.updated_at as an ISO time, or null when it isn't a real SQLite UTC "YYYY-MM-DD HH:MM:SS". */
function rowWrittenAt(updatedAt: string | null): string | null {
  const match = updatedAt === null ? null : /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(updatedAt);
  if (!match) return null;
  const iso = `${match[1]}T${match[2]}.000Z`;
  const time = Date.parse(iso);
  // Date.parse rolls some impossible dates over; require the round trip.
  return Number.isNaN(time) || new Date(time).toISOString() !== iso ? null : iso;
}

/**
 * The tokens as stored: with a grant_id, so two grants an earlier build wrote
 * (which have none) are never taken for the same grant. It is derived from the
 * row, so a retry of the same move stores the same value.
 */
function withGrantId(tokens: Record<string, unknown>, rowState: string): string {
  if (typeof tokens.grant_id === "string" && tokens.grant_id) return JSON.stringify(tokens);
  const grantId = `legacy-${createHash("sha256").update(rowState).digest("hex").slice(0, 32)}`;
  return JSON.stringify({ ...tokens, grant_id: grantId });
}

/** Whole seconds, the resolution sync_state records. */
function second(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

type Reconciled = "none" | "moved" | "kept" | "conflict" | "unreadable";

/**
 * Moves the key's sync_state row, if any, into the store. Call it holding the
 * store's lock. The row is deleted only once the store holds its contents,
 * and only if an earlier build hasn't rewritten it meanwhile.
 *
 * When the store already holds different tokens, the copy written later, to
 * the second, becomes current, so an earlier build's new grant, refresh or
 * clear wins over a stale copy. If the order is unclear (the same second, or
 * a row time that can't be read), the store's copy stays current. Either way
 * the other copy is kept under a name of its own. A row that isn't tokens is
 * kept as it was, so a backup isn't blocked by a row nobody can fix.
 */
function reconcile(db: Database, key: OAuthTokenKey): Reconciled {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = db.prepare("SELECT state, updated_at FROM sync_state WHERE source = ?").get(key) as
      | { state: string; updated_at: string | null }
      | null;
    if (!row) return "none";
    const writtenAt = rowWrittenAt(row.updated_at);
    const keptAt = writtenAt ?? new Date().toISOString();
    let legacy: unknown;
    try {
      legacy = JSON.parse(row.state);
    } catch {
      legacy = undefined;
    }

    let outcome: Reconciled;
    // Where the row's contents now are in the store, and what they read as there.
    let copy: { name: string; value: string } | null;
    if (legacy !== null && !isTokens(legacy)) {
      copy = { name: keepCopy(key, "unreadable", row.state, keptAt), value: row.state };
      outcome = "unreadable";
    } else {
      const legacyValue = legacy === null ? null : withGrantId(legacy, row.state);
      const stored = getStoredSecret(storeName(key));
      copy = legacyValue === null ? null : { name: storeName(key), value: legacyValue };
      outcome = legacyValue === null ? "none" : "moved";
      if (stored === undefined) {
        if (legacyValue !== null) setSecret(storeName(key), legacyValue, { updatedAt: writtenAt ?? undefined });
      } else if (legacyValue !== stored.value) {
        if (writtenAt !== null && second(writtenAt) > second(stored.updatedAt)) {
          keepCopy(key, "replaced", stored.value, stored.updatedAt);
          if (legacyValue === null) deleteSecret(storeName(key));
          else setSecret(storeName(key), legacyValue, { updatedAt: writtenAt });
          outcome = "kept";
        } else {
          if (legacyValue !== null) copy = { name: keepCopy(key, "replaced", legacyValue, keptAt), value: legacyValue };
          outcome = writtenAt === null || second(writtenAt) === second(stored.updatedAt) ? "conflict" : "kept";
        }
      }
    }
    if (copy !== null && getStoredSecret(copy.name)?.value !== copy.value) {
      throw new Error(`Could not verify the ${key} OAuth tokens in the secret store; left them in app-state.db`);
    }
    if (deleteRow(db, key, row)) return outcome;
  }
  throw new Error(`The ${key} OAuth tokens in app-state.db kept changing; left them there`);
}

/**
 * Deletes the key's sync_state row: only if it is still the row that was
 * read, contents and write time both, unless `observed` is null.
 */
function deleteRow(db: Database, key: string, observed: { state: string; updated_at: string | null } | null): boolean {
  // Overwrite the freed bytes rather than leave the token in a free page.
  const previous = (db.prepare("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete;
  db.exec("PRAGMA secure_delete = ON");
  try {
    return observed === null
      ? db.prepare("DELETE FROM sync_state WHERE source = ?").run(key).changes > 0
      : db.prepare("DELETE FROM sync_state WHERE source = ? AND state = ? AND updated_at IS ?")
          .run(key, observed.state, observed.updated_at).changes > 0;
  } finally {
    db.exec(`PRAGMA secure_delete = ${previous ? "ON" : "OFF"}`);
  }
}

/** Moves every OAuth token still in sync_state into the secret store, each key on its own. */
export function migrateOAuthTokens(db: Database = getAppStateDb(), logger: Pick<typeof console, "log" | "warn"> = console): void {
  for (const key of OAUTH_TOKEN_KEYS) {
    try {
      const outcome = withStoreLock(() => reconcile(db, key));
      if (outcome === "moved") logger.log(`[secrets] Moved the ${key} OAuth tokens from app-state.db to the secret store`);
      if (outcome === "kept") {
        logger.warn(`[secrets] app-state.db and the secret store held different ${key} OAuth tokens; used the one written later and kept the other under ${keptPrefix(key)}*`);
      }
      if (outcome === "conflict") {
        logger.warn(`[secrets] app-state.db and the secret store held different ${key} OAuth tokens written in the same second; kept the store's in use and the other under ${keptPrefix(key)}*`);
      }
      if (outcome === "unreadable") {
        logger.warn(`[secrets] app-state.db's sync_state row "${key}" is not OAuth tokens; moved it as it was to ${keptPrefix(key)}unreadable.*`);
      }
    } catch (error) {
      // Our errors name the key and file, never a value.
      logger.warn(`[secrets] Could not move the ${key} OAuth tokens: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Why a backup of this app-state database must not be written: it still has
 * an OAuth token row, malformed ones included, which only happens when the
 * store couldn't take it. Null when it has none.
 */
export function oauthRowsBlockingBackup(db: Database): string | null {
  const placeholders = OAUTH_TOKEN_KEYS.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT source FROM sync_state WHERE source IN (${placeholders}) AND state != 'null' ORDER BY source`)
    .all(...OAUTH_TOKEN_KEYS) as { source: string }[];
  if (rows.length === 0) return null;
  return `app-state.db still holds OAuth tokens in sync_state (${rows.map((row) => row.source).join(", ")}), which a backup would copy; see the service log for why they weren't moved`;
}

const REFRESH_LOCK_WAIT_MS = 120_000;

/**
 * Holds an exclusive SQLite lock on a per-source file beside the store for
 * the length of `work`, waiting without blocking the event loop. The system
 * releases it if its holder dies.
 */
async function withRefreshLock<R>(key: OAuthTokenKey, work: () => Promise<R>): Promise<R> {
  const path = `${secretsFilePath()}.${key}.refresh.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = new Database(path, { create: true });
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
    for (;;) {
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for another ${key} token refresh`, { cause: error });
        await Bun.sleep(50);
      }
    }
    try {
      return await work();
    } finally {
      lock.exec("COMMIT");
    }
  } finally {
    lock.close();
  }
}

/**
 * Creates a token manager for a specific OAuth source.
 *
 * @example
 * ```typescript
 * const tokens = createTokenManager<MonzoTokens>("monzo");
 * const current = tokens.load();
 * ```
 */
export function createTokenManager<T extends OAuthTokens>(key: OAuthTokenKey) {
  // Bringing in an earlier build's row never stops the work it precedes: a
  // failure leaves the row for the next attempt, which a just-rotated token
  // waiting to be saved can't afford.
  const reconcileQuietly = () => {
    try {
      const outcome = reconcile(getAppStateDb(), key);
      if (outcome === "kept" || outcome === "conflict" || outcome === "unreadable") {
        console.warn(`[secrets] Kept a ${key} OAuth token copy from app-state.db under ${keptPrefix(key)}*`);
      }
    } catch (error) {
      console.warn(`[secrets] Could not move the ${key} OAuth tokens: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const locked = <R>(work: () => R): R =>
    withStoreLock(() => {
      reconcileQuietly();
      return work();
    });

  return {
    load(): T | null {
      return locked(() => (parseStored(key, getStoredSecret(storeName(key))?.value) as T | undefined) ?? null);
    },

    /**
     * Stores a new grant, from authorizing or logging in. It is written before
     * an earlier build's row is brought in, so that row, being older, is kept
     * aside rather than overwriting it.
     */
    save(tokens: T): T {
      const stored = { ...tokens, grant_id: randomUUID() };
      withStoreLock(() => {
        setSecret(storeName(key), JSON.stringify(stored));
        reconcileQuietly();
      });
      return stored;
    },

    /**
     * Stores a refresh of `previous` over the tokens stored now, keeping fields
     * added meanwhile, and returns what it stored; null when the grant it came
     * from was cleared or replaced while the refresh was in flight.
     */
    replace(previous: T, next: T): T | null {
      return locked(() => {
        const current = parseStored(key, getStoredSecret(storeName(key))?.value);
        if (!current || current.grant_id !== previous.grant_id) return null;
        const stored = { ...current, ...next, grant_id: previous.grant_id } as T;
        setSecret(storeName(key), JSON.stringify(stored));
        return stored;
      });
    },

    /**
     * Runs a refresh of `previous` holding this source's refresh lock, which
     * spans processes, so two processes never refresh one grant at once: a
     * provider that rotates refresh tokens accepts only one of them. If the
     * grant was refreshed meanwhile, its current tokens are returned instead.
     */
    async refreshing(previous: T, refresh: (current: T) => Promise<T>): Promise<T> {
      return withRefreshLock(key, async () => {
        const current = locked(() => parseStored(key, getStoredSecret(storeName(key))?.value) as T | undefined);
        if (current && current.grant_id === previous.grant_id && current.access_token !== previous.access_token) return current;
        return refresh(current && current.grant_id === previous.grant_id ? current : previous);
      });
    },

    /**
     * Adds fields such as an account name to the tokens stored now, if they
     * are still the grant `of` came from, so a slow caller can neither put
     * back a token refreshed meanwhile nor label a newer grant.
     */
    annotate(of: T, fields: Partial<Omit<T, keyof OAuthTokens>>): void {
      locked(() => {
        const current = parseStored(key, getStoredSecret(storeName(key))?.value);
        const stored = getStoredSecret(storeName(key));
        // Same write time: annotating isn't a newer grant, and mustn't win a reconciliation as one.
        if (stored && current && current.grant_id === of.grant_id) {
          setSecret(storeName(key), JSON.stringify({ ...current, ...fields }), { updatedAt: stored.updatedAt });
        }
      });
    },

    /**
     * Check if tokens are expired (with optional buffer in seconds).
     * @param tokens The tokens to check
     * @param bufferSeconds Consider expired this many seconds before actual expiry (default: 60)
     */
    isExpired(tokens: T, bufferSeconds: number = 60): boolean {
      if (tokens.non_expiring) return false;
      return Date.now() >= tokens.expires_at - bufferSeconds * 1000;
    },

    /** Forgets the tokens everywhere: the store, kept copies, and an earlier build's row. */
    clear(): void {
      withStoreLock(() => {
        deleteRow(getAppStateDb(), key, null);
        deleteSecret(storeName(key));
        for (const name of storedSecretNames(keptPrefix(key))) deleteSecret(name);
      });
    },
  };
}
