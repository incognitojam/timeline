/**
 * One sync run: the canSync check, an optional pre-run guard, and the sync
 * itself, each recorded in sync_log. The scheduler and the single-source runner
 * (src/sync/once.ts) both go through here.
 */

import type { Database } from "bun:sqlite";
import type { LocalWorkGate } from "../jobs/local-work";
import type { SyncConfig } from "./config";
import { completeSyncLog, discardSyncLog, formatSyncResult, recordSkippedSync, startSyncLog } from "./log";
import type { SyncOptions, SyncResult, SyncSource } from "./types";

export interface SyncRunInput {
  appDb: Database;
  source: SyncSource;
  config: SyncConfig;
  /** The source's schedule interval (resolveSyncIntervalMs), passed to sync(). */
  intervalMs: number;
  jobId?: number | null;
  signal?: AbortSignal;
  localWork?: LocalWorkGate;
  verbose?: boolean;
  /** Returns a skip result to defer the run after canSync passes, or null to proceed. */
  guard?: SyncOptions["guard"];
  /** True for a scheduled run, whose repeated skips collapse into one sync_log row. */
  scheduled: boolean;
}

export interface SyncRunOutcome {
  result: SyncResult;
  /** False when canSync or the guard skipped the run before sync() was called. */
  ran: boolean;
}

export async function runSyncSource(input: SyncRunInput): Promise<SyncRunOutcome> {
  const { appDb, source, config } = input;
  const jobId = input.jobId ?? null;
  const report = (result: SyncResult) => {
    if (input.verbose) console.log(formatSyncResult(result));
  };

  const cannotSync = await source.canSync(config.sources[source.name]);
  if (cannotSync) {
    const result: SyncResult = {
      source: source.name,
      success: !source.failOnUnavailable,
      skipped: !source.failOnUnavailable,
      eventsAdded: 0,
      eventsUpdated: 0,
      error: cannotSync,
      durationMs: 0,
    };
    if (source.failOnUnavailable) completeSyncLog(appDb, startSyncLog(appDb, source.name, jobId), result);
    else recordSkippedSync(appDb, jobId, result, input.scheduled);
    report(result);
    return { result, ran: false };
  }

  // A guard runs after canSync because a guard in canSync returns before
  // startSyncLog and would leave no record of the deferral.
  const skip = (await input.guard?.()) ?? (jobId !== null ? source.jobGuard?.(jobId, appDb) : null);
  if (skip) {
    recordSkippedSync(appDb, jobId, skip, input.scheduled);
    report(skip);
    return { result: skip, ran: false };
  }

  const logId = startSyncLog(appDb, source.name, jobId);
  const started = Date.now();
  let result: SyncResult;
  try {
    result = await source.sync({
      verbose: input.verbose ?? false,
      config,
      jobId: jobId ?? undefined,
      signal: input.signal,
      localWork: input.localWork,
      guard: input.guard,
      intervalMs: input.intervalMs,
    });
  } catch (error) {
    completeSyncLog(appDb, logId, {
      source: source.name,
      success: false,
      eventsAdded: 0,
      eventsUpdated: 0,
      durationMs: Date.now() - started,
      error: "Sync source threw an exception",
      metadata: input.signal?.aborted ? { cancelled: true } : undefined,
    });
    throw error;
  }
  if (input.signal?.aborted) {
    // Some sources return partial progress on shutdown. Keep that progress
    // without folding a cancellation into a previous quiet run.
    completeSyncLog(appDb, logId, { ...result, metadata: { ...result.metadata, cancelled: true } });
  } else if (result.skipped && !result.eventsAdded && !result.eventsUpdated) {
    // A run that found nothing to do records like a guard skip, so a source
    // polled every few minutes collapses into one row an hour.
    discardSyncLog(appDb, logId);
    recordSkippedSync(appDb, jobId, result, input.scheduled);
  } else {
    completeSyncLog(appDb, logId, result);
  }
  report(result);
  return { result, ran: true };
}
