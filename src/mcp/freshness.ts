import type { Database } from "../db/sqlite";
import { PLATFORMS } from "../platforms";

/** Sync job coverage can be narrower than the event source. */
export function sourceFreshness(db: Database, source: string, includeUnscheduled = true): string | null {
  const platform = PLATFORMS.find(p => p.meta.sources.some(s => s.id === source));
  if (!platform) return null;
  const jobs = platform.syncSources?.filter(job => source === "discord" || job.name === source) ?? [];
  if (!jobs.length) return includeUnscheduled ? `${source}: unknown (no sync job)` : null;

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
    return parts.join("; ");
  }).join(" · ");
}
