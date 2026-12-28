import { minuteCheck } from "./minute-check";
import type { Database } from "bun:sqlite";
import { getBackupStatus, SET_UP_SQL } from "../api/backup-status";
import type { ServiceConfig } from "../config";
import { getSyncState, setSyncState } from "../db/app-state";
import { BACKUP_SOURCES, type BackupJobStatus } from "../shared/backup-status";
import { FOUND_NOTHING_NEW_SQL } from "../shared/sync-outcome";
import { SYNC_INTERRUPTED } from "../sync/log";
import { SYNC_SOURCES } from "../sync/sources";

const ALERT_STATE = "scheduler:sync-alerts";
const FAILURE_THRESHOLD = 3;

type Change = { source: string; state: "failing" | "overdue" | "recovered"; failures: number };

/**
 * Finished runs, except those a restart or cancellation cut short. A backup that
 * succeeded while the service was stopping is still complete. Binds SYNC_INTERRUPTED.
 */
const CONCLUSIVE_SQL = `finished_at IS NOT NULL AND success IN (0, 1) AND error IS NOT ?
  AND (CASE WHEN json_valid(metadata) THEN
    json_extract(metadata, '$.cancelled') IS NOT 1 AND json_extract(metadata, '$.stoppedReason') IS NOT 'aborted'
    ELSE 1 END OR (success = 1 AND skipped = 0 AND source IN (${BACKUP_SOURCES.map(source => `'${source}'`).join(", ")})))`;

const overdueKey = (source: string) => `${source}:overdue`;

/**
 * The newest run of an overdue backup. The host can wake with a backup already overdue, and the first run can be
 * skipped while the network comes back. Wait for two runs since the last success, the latest started past the
 * deadline and under the current settings.
 */
function findOverdueRun(db: Database, config: ServiceConfig) {
  const backups = new Map<string, BackupJobStatus>(getBackupStatus(db, config, true).jobs.map(job => [job.source, job]));
  const runs = db.query<{ id: number }, [string, string, string, string, string | null]>(`
    SELECT id FROM (
      SELECT max(id) AS id, sum(COALESCE(repeat_count, 1)) AS runs,
        max((SELECT datetime(started_at) FROM jobs WHERE id = sync_log.job_id)) AS started
      FROM sync_log WHERE source = ? AND ${CONCLUSIVE_SQL} AND ${SET_UP_SQL} AND datetime(finished_at) > datetime(?)
    ) WHERE runs > 1 AND started >= datetime(?) AND started >= COALESCE(datetime(?), '')
  `);
  return (source: string, settingsUpdatedAt: string | null) => {
    const backup = backups.get(source);
    if (!backup?.overdueSince) return null;
    return runs.get(source, SYNC_INTERRUPTED, backup.lastSuccess?.at ?? "0000-01-01", backup.overdueSince, settingsUpdatedAt);
  };
}

async function checkSyncAlerts(db: Database, loadConfig: () => Promise<ServiceConfig>, webhook: URL, signal: AbortSignal) {
  const config = await loadConfig();
  // Keep the newest run we notified about until a later success closes it. A backup's overdue alert has its own key.
  const open = getSyncState<Record<string, number>>(db, ALERT_STATE) ?? {};
  const changes: Change[] = [];
  const scheduled = db.query<{ source: string; updatedAt: string | null }, []>(`
    SELECT source, sync_sources.updated_at AS updatedAt FROM sync_sources JOIN scheduler_state USING (source)
    WHERE sync_sources.enabled = 1 AND scheduler_state.enabled = 1 ORDER BY source
  `).all();
  // The source index walks newest first. Stop at the last actual success,
  // however many folded skips or deferrals there have been since.
  const outcomes = db.query<{ id: number; success: number }, [string, string]>(`
    SELECT id, success FROM sync_log
    WHERE source = ? AND ${CONCLUSIVE_SQL}
      AND (skipped = 0 OR (success = 1 AND ${FOUND_NOTHING_NEW_SQL}))
      AND EXISTS (SELECT 1 FROM jobs WHERE id = sync_log.job_id AND kind = 'sync' AND status <> 'cancelled')
    ORDER BY started_at DESC, id DESC
  `);
  const overdueRun = findOverdueRun(db, config);
  for (const { source, updatedAt } of scheduled) {
    if (!SYNC_SOURCES.some((s) => s.enabled && s.name === source)) continue;
    const alerted = Math.max(open[source] ?? 0, open[overdueKey(source)] ?? 0);
    let failures = 0;
    let newest = 0;
    for (const row of outcomes.iterate(source, SYNC_INTERRUPTED)) {
      if (row.id <= alerted) break;
      if (row.success) {
        if (alerted) {
          changes.push({ source, state: "recovered", failures: 0 });
          delete open[source];
          delete open[overdueKey(source)];
        }
        break;
      }
      if (failures === 0) newest = row.id;
      failures++;
    }
    if (open[overdueKey(source)]) continue;
    const run = overdueRun(source, updatedAt);
    if (run) {
      changes.push({ source, state: "overdue", failures });
      open[overdueKey(source)] = run.id;
    } else if (!open[source] && failures >= FAILURE_THRESHOLD) {
      changes.push({ source, state: "failing", failures });
      open[source] = newest;
    }
  }
  if (!changes.length) return;
  const response = await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "Timeline/1.0" },
    body: JSON.stringify({ event: "timeline.sync_health", changes }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  // The status acknowledges delivery even if discarding the body fails.
  void response.body?.cancel().catch(() => {});
  if (!response.ok) throw new Error("Sync alert rejected");
  setSyncState(db, ALERT_STATE, open);
}

export function startSyncAlerts(db: Database, loadConfig: () => Promise<ServiceConfig>, rawWebhook: string | undefined) {
  if (!rawWebhook) return;
  const webhook = URL.parse(rawWebhook);
  if (webhook?.protocol !== "https:" || webhook.username || webhook.password) {
    console.error("[Worker] Sync alerts disabled: TIMELINE_SYNC_ALERT_WEBHOOK must be an HTTPS URL without user info");
    return;
  }

  return minuteCheck(signal => checkSyncAlerts(db, loadConfig, webhook, signal), "[Worker] Sync alert check failed, will retry");
}
