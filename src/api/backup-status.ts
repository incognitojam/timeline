import { formatInterval, type ServiceConfig } from "../config";
import type { Database } from "../db/sqlite";
import { BACKUP_SOURCES, type BackupJobStatus, type BackupStatus } from "../shared/backup-status";
import { INTERRUPTED_SQL, skipReason } from "../shared/sync-outcome";
import { loadSyncSourcesConfig, resolveSyncIntervalMs } from "../sync/config";
import { SYNC_SOURCES } from "../sync/sources";

/** A backup is overdue once this many intervals pass without a success. */
const OVERDUE_INTERVALS = 2;

/** Leaves out runs logged before a backup was set up, which canSync turned away for a missing destination or R2. */
export const SET_UP_SQL = "(error IS NULL OR (error NOT LIKE '%[backup.r2]%' AND error NOT LIKE '%destination not configured%'))";

export function getBackupStatus(db: Database, config: ServiceConfig, schedulerEnabled: boolean): BackupStatus {
  return db.transaction(() => readBackupStatus(db, config, schedulerEnabled)).deferred();
}

type LatestRun = { at: string; success: number; skipped: number; error: string | null; metadata: string | null };

function historyState({ overdueSince, failure, lastSuccess }: Pick<BackupJobStatus, "overdueSince" | "failure" | "lastSuccess">) {
  if (overdueSince) return "overdue";
  if (failure) return "failed";
  return lastSuccess ? "recent" : "pending";
}

function readBackupStatus(db: Database, config: ServiceConfig, schedulerEnabled: boolean): BackupStatus {
  const settings = loadSyncSourcesConfig(db, new Set(BACKUP_SOURCES));
  const now = Date.now();

  // Skips also have success = 1, but only a completed run can make a backup or replace a failure.
  const latestRun = (where: string) => db.query<LatestRun, [string]>(`
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) AS at, success, skipped, error, metadata FROM sync_log
    WHERE source = ? AND datetime(finished_at) IS NOT NULL AND NOT ${INTERRUPTED_SQL} AND ${where}
    ORDER BY started_at DESC, id DESC LIMIT 1
  `);
  const latest = latestRun("TRUE");
  const completed = latestRun("skipped = 0");
  const first = db.query<{ at: string }, [string]>(`
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', started_at) AS at FROM sync_log
    WHERE source = ? AND finished_at IS NOT NULL AND ${SET_UP_SQL} ORDER BY started_at LIMIT 1
  `);
  const successful = db.query<NonNullable<BackupJobStatus["lastSuccess"]>, [string]>(`
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) AS at,
      CASE WHEN json_valid(metadata) THEN
        CASE
          WHEN json_type(metadata, '$.sizeBytes') = 'integer' THEN json_extract(metadata, '$.sizeBytes')
          WHEN json_type(metadata, '$.sizeMB') = 'integer' THEN json_extract(metadata, '$.sizeMB') * 1048576
        END
      END AS sizeBytes
    FROM sync_log
    WHERE source = ? AND skipped = 0 AND success = 1 AND datetime(finished_at) IS NOT NULL
    ORDER BY started_at DESC, id DESC LIMIT 1
  `);

  const notes = (source: string) => {
    const run = latest.get(source);
    const done = completed.get(source);
    return {
      failure: done && !done.success ? { at: done.at, reason: done.error } : null,
      skip: run?.skipped ? { at: run.at, reason: skipReason(run) } : null,
    };
  };
  // A job that has never succeeded counts from its first run.
  const overdueAt = (source: string, lastSuccess: BackupJobStatus["lastSuccess"], intervalMs: number) => {
    const since = lastSuccess ?? first.get(source);
    if (!since) return null;
    const deadline = Date.parse(since.at) + OVERDUE_INTERVALS * intervalMs;
    return now > deadline ? new Date(deadline).toISOString() : null;
  };

  const jobs = BACKUP_SOURCES.map((source): BackupJobStatus => {
    const lastSuccess = successful.get(source);
    const job = settings[source];
    const inactive = { source, interval: null, keepCount: null, lastSuccess, failure: null, skip: null, overdueSince: null };
    const offsite = ["backup-offsite", "backup-history"].includes(source);
    if (offsite && !config.backup.r2?.enabled) return { ...inactive, state: "r2-off" };
    if (!job || (!offsite && (typeof job.destination !== "string" || !job.destination.trim()))) {
      return { ...inactive, state: "unconfigured" };
    }
    if (job.enabled === false) return { ...inactive, state: "disabled" };
    if (!schedulerEnabled) return { ...inactive, state: "scheduler-off" };

    const definition = SYNC_SOURCES.find(s => s.name === source);
    if (!definition) throw new Error(`Unknown backup source: ${source}`);
    const keepCount = source === "backup-history" ? null : job.keep_count ?? definition.configSchema?.find(field => field.key === "keep_count")?.default;
    if (keepCount !== null && (typeof keepCount !== "number" || !Number.isSafeInteger(keepCount) || keepCount < 1)) {
      return { ...inactive, state: "invalid" };
    }
    let intervalMs: number;
    try {
      intervalMs = resolveSyncIntervalMs(job, definition, config.scheduler.default_interval, db);
    } catch {
      return { ...inactive, state: "invalid" };
    }

    const history = { lastSuccess, ...notes(source), overdueSince: overdueAt(source, lastSuccess, intervalMs) };
    return { source, state: historyState(history), interval: formatInterval(intervalMs), keepCount, ...history };
  });
  return { jobs, mediaR2Enabled: Boolean(config.media.r2?.enabled) };
}
