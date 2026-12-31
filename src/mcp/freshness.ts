import { formatInterval } from "../config/types";
import type { Database } from "../db/sqlite";
import { LEGACY_ONLY_SOURCES } from "../shared/sources";
import { PLATFORMS } from "../platforms";
import { describeLiveStatus } from "../shared/live-status";
import { getDefaultSyncInterval, parseSyncSourceSettings } from "../sync/config";
import { isRemoteAgentTarget } from "../sync/remote-agents";
import type { SyncSource } from "../sync/types";

/** Sync job coverage can be narrower than the event source. */
export function sourceFeed(source: string) {
  const platform = PLATFORMS.find(p => p.meta.sources.some(s => s.id === source));
  const jobs = platform?.syncSources?.filter(job => source === "discord" || source === "whatsapp" || job.name === source) ?? [];
  if (jobs.length) return { jobs, kind: "sync" } as const;
  const meta = platform?.meta.sources.find(s => s.id === source);
  if (LEGACY_ONLY_SOURCES.includes(source)) return { jobs, kind: "retired" } as const;
  return { jobs, kind: meta?.eventTypes?.length ? "import" : null } as const;
}

function schedule(db: Database, job: SyncSource) {
  const config = db.query<{ enabled: number; interval: string | null; settings: string; interval_ms: number | null }, [string]>(`
    SELECT c.enabled, c.interval, c.settings, s.interval_ms FROM sync_sources c
    LEFT JOIN scheduler_state s USING (source) WHERE c.source = ?
  `).get(job.name);
  if (!config) return "unconfigured";
  if (!job.enabled || !config.enabled) return "disabled";
  const settings = job.liveInterval ? parseSyncSourceSettings({ source: job.name, settings: config.settings }) : undefined;
  const interval = config.interval ?? getDefaultSyncInterval(job, settings, db) ?? (config.interval_ms ? formatInterval(config.interval_ms) : undefined);
  return interval ? `enabled every ${interval}` : "enabled";
}

export function sourceFreshness(db: Database, source: string): string;
export function sourceFreshness(db: Database, source: string, explicit: boolean): string | null;
export function sourceFreshness(db: Database, source: string, explicit = true): string | null {
  const { jobs, kind } = sourceFeed(source);
  if (!jobs.length) {
    if (!explicit) return null;
    if (kind === "retired") return `${source}: retired (historical events only)`;
    if (kind === "import") return `${source}: imports, no scheduled sync`;
    return `${source}: no scheduled sync`;
  }

  const history = db.prepare<{ success: string | null; failure: string | null; skipped: string | null }, [string]>(`
    SELECT max(finished_at) FILTER (WHERE success=1 AND skipped=0) AS success,
           max(finished_at) FILTER (WHERE success=0 AND skipped=0) AS failure,
           max(finished_at) FILTER (WHERE skipped=1) AS skipped
    FROM sync_log WHERE source=? AND finished_at IS NOT NULL
      AND coalesce(CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.cancelled') END,0)=0
  `);
  return jobs.map(job => {
    const row = history.get(job.name);
    if (!row) throw new Error("Missing sync history aggregate");
    const { success, failure, skipped } = row;
    const scope = job.name === "discord" ? "discord (full sync, including configured servers)" : job.name;
    const parts = [`${scope}: ${success ?? "unknown (no recorded success)"}`];
    if (failure && (!success || failure > success)) parts.push(`failed at ${failure}`);
    if (skipped && (!success || skipped > success)) {
      const row = db.query<{ reason: string | null }, [string,string]>(`
        SELECT CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.skipReason') END AS reason
        FROM sync_log WHERE source=? AND finished_at=? AND skipped=1 ORDER BY id DESC LIMIT 1
      `).get(job.name, skipped);
      parts.push(`skipped at ${skipped}${typeof row?.reason === "string" ? ` (${row.reason.slice(0,100)})` : ""}`);
    }
    if (explicit) parts.push(isRemoteAgentTarget(job.name) ? `local job ${schedule(db, job)}` : schedule(db, job));
    const live = job.liveStatus?.(db);
    // In sync_log's UTC "YYYY-MM-DD HH:MM:SS" form.
    if (live?.state === "phone_not_responding") parts.push(`waiting for phone since ${live.since.slice(0, 19).replace("T", " ")}`);
    else if (live) parts.push(`live updates: ${describeLiveStatus(live, (iso) => iso.slice(0, 19).replace("T", " "))}`);
    return parts.join("; ");
  }).join(" · ");
}
