import { formatInterval, type ServiceConfig } from "../config";
import type { Database } from "../db/sqlite";
import { BACKUP_SOURCES, type BackupJobStatus, type BackupStatus } from "../shared/backup-status";
import { loadSyncSourcesConfig, resolveSyncIntervalMs } from "../sync/config";
import { SYNC_SOURCES } from "../sync/sources";

export function getBackupStatus(db: Database, config: ServiceConfig, schedulerEnabled: boolean): BackupStatus {
  return db.transaction(() => readBackupStatus(db, config, schedulerEnabled)).deferred();
}

function historyState(latest: { success: number } | null, lastSuccess: BackupJobStatus["lastSuccess"], intervalMs: number, now: number) {
  if (latest?.success === 0) return "failed";
  if (!lastSuccess) return "pending";
  return now - Date.parse(lastSuccess.at) > 2 * intervalMs ? "overdue" : "recent";
}

function readBackupStatus(db: Database, config: ServiceConfig, schedulerEnabled: boolean): BackupStatus {
  const settings = loadSyncSourcesConfig(db, new Set(BACKUP_SOURCES));
  const now = Date.now();

  // Skips also have success = 1. Only completed attempts can replace a failure or a backup.
  const latest = db.query<{ success: number }, [string]>(`
    SELECT success FROM sync_log
    WHERE source = ? AND skipped = 0 AND finished_at IS NOT NULL
    ORDER BY started_at DESC, id DESC LIMIT 1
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

  const jobs = BACKUP_SOURCES.map((source): BackupJobStatus => {
    const lastSuccess = successful.get(source);
    const job = settings[source];
    const inactive = { source, interval: null, keepCount: null, lastSuccess };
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

    const state = historyState(latest.get(source), lastSuccess, intervalMs, now);
    return { source, state, interval: formatInterval(intervalMs), keepCount, lastSuccess };
  });
  return { jobs, mediaR2Enabled: Boolean(config.media.r2?.enabled) };
}
