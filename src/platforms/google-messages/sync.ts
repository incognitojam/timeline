/**
 * Google Messages sync source.
 *
 * Runs the paired `timeline-gmessages` sidecar (tools/timeline-gmessages) as a
 * one-shot subprocess and imports its JSONL output. The sidecar owns the
 * Google session (`session.json` in the state directory); this source only
 * tracks cursors — one per conversation, persisted as each conversation
 * completes, so an interrupted run (network, sleep, restart) resumes where it
 * stopped instead of starting over. See docs/user/source-setup.md.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { getGoogleMessagesBinaryPath, GOOGLE_MESSAGES_STATE_DIR } from "../../runtime-paths";
import { expandPath } from "../../config";
import { getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { conversationTypeClause } from "../../db/conversation-types";
import { getDb, initDb } from "../../db/schema";
import type { ConversationRefresh, SyncOptions, SyncResult, SyncSource } from "../../sync/types";
import { EVENT_SOURCE, importGoogleMessages, type ImportStats } from "./parser";
import { existingMediaManifest } from "./existing-media";
import { backgroundCommand } from "../../lib/background-priority";

export const DEFAULT_STATE_DIR = GOOGLE_MESSAGES_STATE_DIR;
export const SESSION_FILE = "session.json";
/**
 * Re-fetch this far behind a conversation's cursor so messages that land with
 * an older timestamp (delayed delivery, phone clock skew) are not missed;
 * re-imports are no-ops on the unique source_id.
 */
export const SYNC_OVERLAP_MS = 60 * 60 * 1000;
/**
 * How often a run lists every conversation instead of stopping at the last
 * clean run. Catches what the phone's newest-first order cannot surface: a
 * conversation with no cursor whose latest message is old, or a message
 * delivered late with an old timestamp. It is also the only listing of spam
 * and blocked conversations (see foldersFor).
 */
export const FULL_LISTING_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * How far behind each cursor a full listing re-fetches. The phone reports a
 * reaction only as part of the message it landed on, so a reaction added after
 * that message left the overlap window is picked up here, or not at all.
 */
export const REACTION_REFRESH_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * The `-folder` a run lists. A run with a cutoff skips spam and blocked, so a
 * message there waits for the daily full listing. Archive is listed every run:
 * a conversation can stay archived when a message arrives (KEEP_ARCHIVED).
 */
function foldersFor(listUntil: number | undefined): string {
  return listUntil === undefined ? "all" : "inbox,archive";
}
/**
 * Prefix of the per-run directory (inside the state dir) the sidecar downloads
 * media into. Files leave it as the importer stores them; the directory is
 * removed when the run ends, and any left behind by a crash is swept next run.
 */
export const MEDIA_STAGING_PREFIX = "media-staging-";

export interface GoogleMessagesSyncState {
  /** Conversation id → wall-clock start (Unix ms) of the run that last fully paged it. */
  conversations: Record<string, number>;
  /** Start (Unix ms) of the last run that finished with every conversation it listed paged. */
  listedThrough?: number;
  /** Start (Unix ms) of the last such run that listed every conversation. */
  fullListingAt?: number;
}

interface ResolvedConfig {
  account: string;
  binary: string;
  stateDir: string;
}

export function resolveGoogleMessagesConfig(config: Record<string, unknown> | undefined): ResolvedConfig | string {
  const account = typeof config?.account === "string" ? config.account.trim() : "";
  if (!account) return `Missing 'account' in ${EVENT_SOURCE} sync config`;
  const binary = expandPath(typeof config?.binary === "string" && config.binary !== "" ? config.binary : getGoogleMessagesBinaryPath());
  const stateDir = expandPath(typeof config?.state_dir === "string" && config.state_dir !== "" ? config.state_dir : DEFAULT_STATE_DIR);
  return { account, binary, stateDir };
}

function loadState(): GoogleMessagesSyncState {
  const state = getSyncState<Partial<GoogleMessagesSyncState>>(getAppStateDb(), EVENT_SOURCE);
  return { ...state, conversations: state?.conversations ?? {} };
}

/** Per-conversation `since` values handed to the sidecar, `lookback` behind each cursor. */
export function cursorsFor(state: GoogleMessagesSyncState, lookback: number): Record<string, number> {
  return Object.fromEntries(
    Object.entries(state.conversations).map(([id, completedAt]) => [id, Math.max(0, completedAt - lookback)]),
  );
}

/**
 * The `-list-until` cutoff for a run: everything older was paged by the last
 * clean run, and that run's own cutoff covers what came before it, back to a
 * full listing. Undefined means list every conversation.
 */
export function listUntilFor(state: GoogleMessagesSyncState, now: number): number | undefined {
  const { listedThrough, fullListingAt } = state;
  if (listedThrough === undefined || fullListingAt === undefined) return undefined;
  if (now - fullListingAt >= FULL_LISTING_INTERVAL_MS) return undefined;
  return Math.max(0, listedThrough - SYNC_OVERLAP_MS);
}

function createMediaStaging(stateDir: string): string {
  for (const entry of readdirSync(stateDir)) {
    if (entry.startsWith(MEDIA_STAGING_PREFIX)) rmSync(join(stateDir, entry), { recursive: true, force: true });
  }
  return mkdtempSync(join(stateDir, MEDIA_STAGING_PREFIX));
}

interface SidecarRun<T> {
  exitCode: number | null;
  stderrTail: string;
  result: T;
}

/**
 * Spawn the sidecar with the cursor map on stdin and stream its JSONL stdout
 * into `consume`, downloading attachments into `mediaDir`. If consuming
 * throws, the sidecar is killed so it cannot linger blocked on a full pipe.
 */
async function runSidecar<T>(
  config: ResolvedConfig,
  cursors: Record<string, number>,
  listUntil: number | undefined,
  mediaDir: string,
  signal: AbortSignal | undefined,
  nativeId: string | undefined,
  consume: (lines: AsyncIterable<string>) => Promise<T>,
): Promise<SidecarRun<T>> {
  const scope = nativeId ? ["-conversation", nativeId] : ["-folder", foldersFor(listUntil)];
  const listUntilArgs = listUntil === undefined ? [] : ["-list-until", String(listUntil)];
  const [command, ...args] = backgroundCommand([config.binary, "dump", ...scope, "-cursors", "-", "-media", mediaDir, "-existing-media", join(mediaDir, "existing-media.json"), ...listUntilArgs]);
  const proc = spawn(command, args, {
    cwd: config.stateDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderrTail = "";
  proc.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4_000);
  });
  let spawnError: Error | null = null;
  // "close" waits for stdio to drain (the normal path); "exit" fires as soon
  // as the process is gone, which is all the kill path can rely on — a
  // descendant could keep the pipe open.
  const closed = new Promise<number | null>((resolve) => {
    proc.on("error", (error) => {
      spawnError = error;
      resolve(null);
    });
    proc.on("close", resolve);
  });
  const exited = new Promise<void>((resolve) => {
    proc.on("error", () => resolve());
    proc.on("exit", () => resolve());
  });
  const onAbort = () => proc.kill();
  signal?.addEventListener("abort", onAbort, { once: true });
  // A spawn failure surfaces via the "error" event; a write to its dead stdin
  // must not raise a second, unhandled one.
  proc.stdin.on("error", () => {});
  proc.stdin.end(JSON.stringify(cursors));

  try {
    const result = await consume(createInterface({ input: proc.stdout, crlfDelay: Number.POSITIVE_INFINITY }));
    const exitCode = await closed;
    if (spawnError) throw spawnError;
    return { exitCode, stderrTail, result };
  } catch (error) {
    proc.kill();
    await exited;
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export const googleMessagesSyncSource: SyncSource = {
  name: EVENT_SOURCE,
  description: "Sync SMS, MMS and RCS messages and their attachments from Google Messages via the paired timeline-gmessages sidecar",
  enabled: true,
  defaultInterval: "30m",
  configSchema: [
    {
      key: "account",
      type: "string",
      label: "Account label",
      required: true,
      description: "Stored as source_account on every event (e.g. your name or the phone's nickname).",
    },
    {
      key: "binary",
      type: "string",
      format: "path",
      label: "Sidecar binary",
      get default() { return getGoogleMessagesBinaryPath(); },
      description: "Bundled with Timeline.app; override only to use a custom sidecar.",
    },
    {
      key: "state_dir",
      type: "string",
      format: "path",
      label: "State directory",
      default: DEFAULT_STATE_DIR,
      description: "Holds session.json written by `timeline-gmessages pair`",
    },
  ],

  async canSync(config?: Record<string, unknown>): Promise<string | null> {
    const resolved = resolveGoogleMessagesConfig(config);
    if (typeof resolved === "string") return resolved;
    try {
      accessSync(resolved.binary, constants.X_OK);
    } catch {
      return `Sidecar binary not found or not executable at ${resolved.binary}`;
    }
    if (!existsSync(join(resolved.stateDir, SESSION_FILE))) {
      return `Not paired: run \`${resolved.binary} pair\` in ${resolved.stateDir}`;
    }
    return null;
  },

  sync: (options) => syncMessages(options),
};

export const googleMessagesRefresh: ConversationRefresh = {
  source: EVENT_SOURCE,
  syncSource: googleMessagesSyncSource,
  async resolve({ conversationId, accounts, settings, db }) {
    const config = resolveGoogleMessagesConfig(settings);
    if (typeof config === "string" || accounts.length !== 1 || accounts[0] !== config.account) {
      return { ok: false, reason: "Conversation does not resolve to the paired account" };
    }
    const rows = await db.query<{ id: unknown }>(
      `SELECT DISTINCT json_extract(raw_data, '$.conversation_id') AS id
       FROM events WHERE source = ? AND source_account = ? AND conversation_id = ?
         AND ${conversationTypeClause()} LIMIT 2`, EVENT_SOURCE, config.account, conversationId,
    );
    const row = rows[0];
    if (rows.length !== 1 || typeof row?.id !== "string" || !row.id.trim()) {
      return { ok: false, reason: "Conversation does not resolve to one phone thread" };
    }
    return { ok: true, target: { account: config.account, conversationId, nativeId: row.id } };
  },
  run(target, options) {
    if (!target.nativeId) throw new Error("Missing native conversation ID");
    return syncMessages(options, { nativeId: target.nativeId, conversationId: target.conversationId });
  },
};

async function syncMessages(options: SyncOptions, target?: { nativeId: string; conversationId: string }): Promise<SyncResult> {
  const nativeId = target?.nativeId;
  const startTime = Date.now();
  const fail = (error: string, stats?: ImportStats): SyncResult => ({
    source: EVENT_SOURCE,
    success: false,
    eventsAdded: stats?.imported ?? 0,
    eventsUpdated: stats?.reactionsUpdated ?? 0,
    error,
    durationMs: Date.now() - startTime,
    ...(stats ? { metadata: metadataFor(stats) } : {}),
  });

  const resolved = resolveGoogleMessagesConfig(options.config.sources[EVENT_SOURCE]);
  if (typeof resolved === "string") return fail(resolved);

  const appState = getAppStateDb();
  const state = loadState();
  const listUntil = nativeId ? undefined : listUntilFor(state, startTime);
  const cursors = nativeId
    ? { [nativeId]: Math.max(0, (state.conversations[nativeId] ?? 0) - SYNC_OVERLAP_MS) }
    : cursorsFor(state, listUntil === undefined ? REACTION_REFRESH_MS : SYNC_OVERLAP_MS);

  const db = getDb();
  initDb(db);
  let mediaDir: string | undefined;
  try {
    mediaDir = createMediaStaging(resolved.stateDir);
    writeFileSync(join(mediaDir, "existing-media.json"), JSON.stringify(await existingMediaManifest(db, resolved.account, target?.conversationId)), { mode: 0o600 });
    const run = await runSidecar<ImportStats>(resolved, cursors, listUntil, mediaDir, options.signal, nativeId, (lines) =>
      importGoogleMessages(db, lines, {
        sourceAccount: resolved.account,
        importBatch: `${EVENT_SOURCE}-${resolved.account}-${startTime}`,
        mediaDir,
        onConversationDone: (conversationId) => {
          if (nativeId && nativeId !== conversationId) throw new Error("Unexpected conversation completion");
          state.conversations[conversationId] = startTime;
          setSyncState(appState, EVENT_SOURCE, state);
        },
      }),
    );
    const stats = run.result;
    if (run.exitCode !== 0) {
      return fail(`timeline-gmessages exited with code ${run.exitCode}: ${run.stderrTail.trim()}`, stats);
    }
    if (stats.conversationsFailed.length > 0) {
      return fail(
        `${stats.conversationsFailed.length} conversation(s) could not be fully paged (will retry next run): ${stats.conversationsFailed.join(", ")}`,
        stats,
      );
    }
    if (nativeId) {
      if (stats.conversationsDone !== 1) return fail("Missing conversation completion", stats);
    } else {
      state.listedThrough = startTime;
      if (listUntil === undefined) state.fullListingAt = startTime;
      setSyncState(appState, EVENT_SOURCE, state);
    }
    return {
      source: EVENT_SOURCE,
      success: true,
      eventsAdded: stats.imported,
      eventsUpdated: stats.reactionsUpdated,
      durationMs: Date.now() - startTime,
      metadata: { ...metadataFor(stats), resumedConversations: Object.keys(cursors).length },
    };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    db.close();
    if (mediaDir) rmSync(mediaDir, { recursive: true, force: true });
  }
}

function metadataFor(stats: ImportStats): Record<string, unknown> {
  const { imported: _imported, conversationsFailed, ...rest } = stats;
  return { ...rest, conversationsFailed: conversationsFailed.length };
}
