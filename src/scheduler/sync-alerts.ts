import type { Database } from "bun:sqlite";
import { getSyncState, setSyncState } from "../db/app-state";
import { FOUND_NOTHING_NEW_SQL } from "../shared/sync-outcome";
import { SYNC_INTERRUPTED } from "../sync/log";
import { SYNC_SOURCES } from "../sync/sources";

const ALERT_STATE = "scheduler:sync-alerts";
const FAILURE_THRESHOLD = 3;

type Change = { source: string; state: "failing" | "recovered"; failures: number };

async function checkSyncAlerts(db: Database, webhook: URL, signal: AbortSignal) {
  // Keep the newest failure we notified about until a later success closes it.
  const open = getSyncState<Record<string, number>>(db, ALERT_STATE) ?? {};
  const changes: Change[] = [];
  const scheduled = db.query<{ source: string }, []>(`
    SELECT source FROM sync_sources JOIN scheduler_state USING (source)
    WHERE sync_sources.enabled = 1 AND scheduler_state.enabled = 1 ORDER BY source
  `).all();
  // The source index walks newest first. Stop at the last actual success,
  // however many folded skips or deferrals there have been since.
  const outcomes = db.query<{ id: number; success: number }, [string, string]>(`
    SELECT id, success FROM sync_log
    WHERE source = ? AND finished_at IS NOT NULL AND success IN (0, 1)
      AND error IS NOT ?
      AND (skipped = 0 OR (success = 1 AND ${FOUND_NOTHING_NEW_SQL}))
      AND CASE WHEN json_valid(metadata) THEN
        json_extract(metadata, '$.cancelled') IS NOT 1 AND json_extract(metadata, '$.stoppedReason') IS NOT 'aborted'
        ELSE 1 END
      AND EXISTS (SELECT 1 FROM jobs WHERE id = sync_log.job_id AND kind = 'sync' AND status <> 'cancelled')
    ORDER BY started_at DESC, id DESC
  `);
  for (const { source } of scheduled) {
    if (!SYNC_SOURCES.some((s) => s.enabled && s.name === source)) continue;
    let failures = 0;
    let newest = 0;
    for (const row of outcomes.iterate(source, SYNC_INTERRUPTED)) {
      if (open[source] && row.id <= open[source]) break;
      if (row.success) {
        if (open[source]) {
          changes.push({ source, state: "recovered", failures: 0 });
          delete open[source];
        }
        break;
      }
      if (failures === 0) newest = row.id;
      failures++;
    }
    if (!open[source] && failures >= FAILURE_THRESHOLD) {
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

export function startSyncAlerts(db: Database, rawWebhook: string | undefined) {
  if (!rawWebhook) return;
  const webhook = URL.parse(rawWebhook);
  if (webhook?.protocol !== "https:" || webhook.username || webhook.password) {
    console.error("[Worker] Sync alerts disabled: TIMELINE_SYNC_ALERT_WEBHOOK must be an HTTPS URL without user info");
    return;
  }

  const stop = new AbortController();
  let pending: Promise<void> | undefined;
  const tick = () => {
    if (pending) return;
    pending = checkSyncAlerts(db, webhook, stop.signal).catch(() => {
      // Transport exceptions can include the private webhook URL.
      if (!stop.signal.aborted) console.error("[Worker] Sync alert check failed, will retry");
    }).finally(() => { pending = undefined; });
  };
  tick();
  const timer = setInterval(tick, 60_000);
  return () => {
    clearInterval(timer);
    stop.abort();
    return pending;
  };
}
