import { PHONE_SKIP_REASON } from "../shared/live-status";
import { googleMessagesMeta } from "../platforms/google-messages/meta";
import { minuteCheck } from "./minute-check";
import type { Database } from "bun:sqlite";
import { getBackupStatus, SET_UP_SQL } from "../api/backup-status";
import type { ServiceConfig } from "../config";
import { getSyncState, setSyncState } from "../db/app-state";
import type { BackupJobStatus } from "../shared/backup-status";
import { FOUND_NOTHING_NEW_SQL, INTERRUPTED_SQL } from "../shared/sync-outcome";
import { SYNC_SOURCES } from "../sync/sources";

const ALERT_STATE = "scheduler:sync-alerts";
const FAILURE_THRESHOLD = 3;

type Change = { source: string; state: "failing" | "overdue" | "recovered"; failures: number };

const CONCLUSIVE_SQL = `finished_at IS NOT NULL AND success IN (0, 1) AND NOT ${INTERRUPTED_SQL}`;

const overdueKey = (source: string) => `${source}:overdue`;

/**
 * The newest run of an overdue backup. The host can wake with a backup already overdue, and the first run can be
 * skipped while the network comes back. Wait for two runs since the last success, the latest started past the
 * deadline and under the current settings.
 */
function findOverdueBackup(db: Database, config: ServiceConfig) {
  const backups = new Map<string, BackupJobStatus>(getBackupStatus(db, config, true).jobs.map(job => [job.source, job]));
  const runs = db.query<{ id: number }, [string, string, string, string | null]>(`
    SELECT id FROM (
      SELECT max(id) AS id, sum(COALESCE(repeat_count, 1)) AS runs,
        max((SELECT datetime(started_at) FROM jobs WHERE id = sync_log.job_id)) AS started
      FROM sync_log WHERE source = ? AND ${CONCLUSIVE_SQL} AND ${SET_UP_SQL} AND datetime(finished_at) > datetime(?)
    ) WHERE runs > 1 AND started >= datetime(?) AND started >= COALESCE(datetime(?), '')
  `);
  return (source: string, settingsUpdatedAt: string | null) => {
    const backup = backups.get(source);
    if (!backup?.overdueSince) return null;
    return runs.get(source, backup.lastSuccess?.at ?? "0000-01-01", backup.overdueSince, settingsUpdatedAt);
  };
}

function overduePhone(db: Database) {
  return db.query<{ id: number }, [string, string]>(`
    WITH runs AS NOT MATERIALIZED (
      SELECT id, started_at, finished_at, success, skipped, metadata FROM sync_log
      WHERE source = ? AND ${CONCLUSIVE_SQL}
        AND EXISTS (SELECT 1 FROM jobs WHERE id = sync_log.job_id AND kind = 'sync' AND status <> 'cancelled')
    ), last_success AS (
      SELECT id, started_at, finished_at FROM runs WHERE success = 1 AND skipped = 0 ORDER BY started_at DESC, id DESC LIMIT 1
    )
    SELECT max(id) AS id FROM runs
    WHERE started_at >= COALESCE((SELECT started_at FROM last_success), '')
      AND id > COALESCE((SELECT id FROM last_success), 0) AND skipped = 1
      AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.skipReason') END = ?
    HAVING max(id) IS NOT NULL AND datetime(COALESCE((SELECT finished_at FROM last_success), min(started_at))) <= datetime('now', '-24 hours')
  `).get(googleMessagesMeta.id, PHONE_SKIP_REASON);
}

async function checkSyncAlerts(db: Database, loadConfig: () => Promise<ServiceConfig>, webhook: URL, signal: AbortSignal) {
  const config = await loadConfig();
  // Keep the newest run we notified about until a later success closes it. An overdue alert has its own key.
  const open = getSyncState<Record<string, number>>(db, ALERT_STATE) ?? {};
  const changes: Change[] = [];
  const scheduled = db.query<{ source: string; updatedAt: string | null }, []>(`
    SELECT source, sync_sources.updated_at AS updatedAt FROM sync_sources JOIN scheduler_state USING (source)
    WHERE sync_sources.enabled = 1 AND scheduler_state.enabled = 1 ORDER BY source
  `).all();
  // The source index walks newest first. Stop at the last actual success,
  // however many folded skips or deferrals there have been since.
  const outcomes = db.query<{ id: number; success: number }, [string]>(`
    SELECT id, success FROM sync_log
    WHERE source = ? AND ${CONCLUSIVE_SQL}
      AND (skipped = 0 OR (success = 1 AND ${FOUND_NOTHING_NEW_SQL}))
      AND EXISTS (SELECT 1 FROM jobs WHERE id = sync_log.job_id AND kind = 'sync' AND status <> 'cancelled')
    ORDER BY started_at DESC, id DESC
  `);
  const overdueBackup = findOverdueBackup(db, config);
  for (const { source, updatedAt } of scheduled) {
    if (!SYNC_SOURCES.some((s) => s.enabled && s.name === source)) continue;
    const alerted = Math.max(open[source] ?? 0, open[overdueKey(source)] ?? 0);
    let failures = 0;
    let newest = 0;
    for (const row of outcomes.iterate(source)) {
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
    const run = source === googleMessagesMeta.id ? overduePhone(db) : overdueBackup(source, updatedAt);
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
