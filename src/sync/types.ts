// Sync orchestrator types

import type { SyncConfig } from "./config";
import type { LocalWorkGate } from "../jobs/local-work";
import type { QueryExecutor } from "../db/pool";

export interface SyncOptions {
  verbose: boolean;
  config: SyncConfig;
  jobId?: number;
  signal?: AbortSignal;
  localWork?: LocalWorkGate;
  /** Recheck scheduled guards after lengthy local preparation. Absent for manual runs. */
  guard?: () => Promise<SyncResult | null>;
  /** The source's resolved schedule interval (see resolveSyncIntervalMs). */
  intervalMs?: number;
}

export interface SyncResult {
  source: string;
  success: boolean;
  /**
   * True when a guard or the source deferred the run (e.g. on a blocked
   * network), or the source ran and found nothing new; it says why in
   * `metadata.skipReason`, and scheduled skips without changes fold hourly (see
   * recordSkippedSync). A run that found nothing new also records its
   * `metadata.requests`, which tells the two apart (see foundNothingNew).
   * `success` stays true — neither is a failure — so this is a distinct
   * outcome rather than `success: false`.
   */
  skipped?: boolean;
  eventsAdded: number;
  eventsUpdated: number;
  error?: string;
  durationMs: number;
  /** Source-specific metadata (e.g., backup size, deleted count) */
  metadata?: Record<string, unknown>;
}

interface SyncSourceConfigFieldBase {
  key: string;
  label: string;
  description?: string;
  required?: boolean;
  placeholder?: string;
}

export type SyncSourceConfigField =
  | (SyncSourceConfigFieldBase & {
      type: "string";
      default?: string;
      format?: "path";
    })
  | (SyncSourceConfigFieldBase & { type: "boolean"; default?: boolean })
  | (SyncSourceConfigFieldBase & { type: "string-list"; default?: string[] })
  | (SyncSourceConfigFieldBase & {
      type: "number";
      default?: number;
      integer?: boolean;
      min?: number;
      max?: number;
    })
  | (SyncSourceConfigFieldBase & { type: "select"; options: string[]; default?: string });

/**
 * A credential the source reads with getSecret (src/config/secrets.ts), set
 * on its Sync page and never returned by the API.
 */
export interface SyncSourceSecret {
  /** The environment variable that also supplies it, and its name in secrets.json. */
  name: string;
  label: string;
  description?: string;
  /** A URL setting the secret is sent to: it is kept only while that setting's origin is unchanged. */
  boundTo?: string;
}

export interface SyncSource {
  /** Unique identifier for the sync source (e.g., "monzo", "discord") */
  name: string;

  /** Human-readable description */
  description: string;

  /** Whether this source is enabled for sync */
  enabled: boolean;

  /** Interval when none is stored for this source, instead of `scheduler.default_interval`. */
  defaultInterval?: string;

  /** Replaces the default while live updates are enabled and connected. */
  liveInterval?: string;

  /**
   * A restart wastes a run of this source: it can't resume, and starting over
   * is expensive. Automatic service updates on the Mac wait for it.
   */
  protectedFromUpdates?: true;

  /** Editable per-source settings exposed by the API and web UI. */
  configSchema?: SyncSourceConfigField[];

  /** Credentials entered on the Sync page. */
  secrets?: SyncSourceSecret[];

  /**
   * Validates a `settings` PATCH and merges it into the stored settings, for a
   * source whose settings are nested rather than `configSchema` fields.
   */
  mergeSettingsPatch?: (
    patch: unknown,
    existingSettings: Record<string, unknown>,
  ) => { settings: Record<string, unknown> } | { error: string; field: string };

  /** Local-only OAuth credential status for the sync dashboard, when applicable. */
  authStatus?: () => import("../lib/oauth-tokens").OAuthAuthStatus;
  connection?: () => import("../shared/oauth").GoogleHealthConnectionInfo;

  /** The connection of a source that stores what is pushed to it; null while it is not connected. */
  liveStatus?: (appDb: import("bun:sqlite").Database) => import("../shared/live-status").LiveStatus | null;

  /**
   * Check if sync can run (e.g., credentials exist, DB accessible, path configured).
   * Returns a message if sync cannot run, null if it can.
   * @param config - Optional source config from config.toml
   */
  canSync(config?: Record<string, unknown>): Promise<string | null>;

  /** Treat a failed preflight as a sync failure instead of a deferral. */
  failOnUnavailable?: boolean;

  /** Defer a queued job whose trigger no longer applies, preserving the regular schedule. */
  jobGuard?: (jobId: number, appDb: import("bun:sqlite").Database) => SyncResult | null;

  /**
   * Run the sync operation.
   * Should handle its own error catching and return a SyncResult.
   */
  sync(options: SyncOptions): Promise<SyncResult>;
}

// Sync log entry stored in app-state.db
export interface SyncLogEntry {
  id: number;
  job_id: number | null;
  source: string;
  started_at: string;
  finished_at: string | null;
  success: number; // SQLite boolean
  skipped: number; // SQLite boolean — see SyncResult.skipped
  /** Scheduled skips this row stands for (see recordSkippedSync); NULL counts as one run. */
  repeat_count: number | null;
  events_added: number;
  events_updated: number;
  error: string | null;
  duration_ms: number | null;
  metadata: string | null; // JSON string
}

/** One stored conversation a {@link ConversationRefresh} can sync on its own. */
export interface RefreshTarget {
  /** Pins the underlying thread when its ID differs from the displayed conversation key. */
  nativeId?: string;
  account: string;
  conversationId: string;
}

export type RefreshCheck = { ok: true; target: RefreshTarget } | { ok: false; reason: string };

/**
 * Syncs one stored conversation instead of a whole source: new messages only,
 * from the conversation's established cursor. See src/sync/refresh.ts.
 */
export interface ConversationRefresh {
  /** The event source whose conversations this refreshes. */
  source: string;
  /** The sync source whose job runs the refresh; it must be enabled and able to sync. */
  syncSource: SyncSource;
  /**
   * Resolve a displayed conversation to a target, or say why it can't be
   * refreshed. Runs in the API, and again in the worker before the refresh.
   */
  resolve(args: {
    conversationId: string;
    /** Distinct accounts with stored events in the conversation (at most two). */
    accounts: string[];
    settings: Record<string, unknown> | undefined;
    /** timeline.db, for what the stored conversation says about itself. */
    db: QueryExecutor;
  }): Promise<RefreshCheck>;
  /** Runs in the worker's serial lane, which holds the local-work gate throughout. */
  run(target: RefreshTarget, options: SyncOptions): Promise<SyncResult>;
}
