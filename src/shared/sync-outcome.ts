import { BACKUP_SOURCES } from "./backup-status";
import { isRecord } from "./guards";

/** The error left on a run that was still going when the service stopped. */
export const SYNC_INTERRUPTED = "Interrupted by service restart";

/** `metadata` is a SyncResult's object or a sync_log row's JSON. */
function parseMetadata(metadata: unknown): unknown {
  if (typeof metadata !== "string") return metadata;
  try {
    return JSON.parse(metadata);
  } catch {
    return null;
  }
}

/**
 * A skipped run that made requests or checked Discord locally ran and found
 * nothing new. Other skips were deferred. Quiet runs fold hourly (see
 * recordSkippedSync).
 */
export function foundNothingNew(skipped: boolean | number, metadata: unknown): boolean {
  if (!skipped) return false;
  const parsed = parseMetadata(metadata);
  return isRecord(parsed) && (parsed.listing === "app" || (typeof parsed.requests === "number" && parsed.requests > 0));
}

/** Why a run was skipped: a guard's or source's `metadata.skipReason`, else canSync's message. */
export function skipReason(run: { error?: string | null; metadata?: unknown }): string | null {
  const parsed = parseMetadata(run.metadata);
  return isRecord(parsed) && typeof parsed.skipReason === "string" ? parsed.skipReason : run.error ?? null;
}

/** foundNothingNew for a sync_log row, as SQL that is never NULL. */
export const FOUND_NOTHING_NEW_SQL =
  "(skipped = 1 AND COALESCE(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.listing') = 'app' OR (json_type(metadata, '$.requests') IN ('integer', 'real') AND json_extract(metadata, '$.requests') > 0) END, 0))";

/**
 * A run that a cancellation or restart cut short, so it neither succeeded nor
 * failed. A backup that succeeded while the service was stopping is complete;
 * other sources report partial progress as a success.
 */
export function wasInterrupted(run: { source: string; success: number | null; skipped: number; error: string | null; metadata: string | null }): boolean {
  if (run.error === SYNC_INTERRUPTED) return true;
  if (run.success === 1 && run.skipped === 0 && BACKUP_SOURCES.some(source => source === run.source)) return false;
  const parsed = parseMetadata(run.metadata);
  return isRecord(parsed) && (parsed.cancelled === true || parsed.cancelled === 1 || parsed.stoppedReason === "aborted");
}

/** wasInterrupted for a sync_log row, as SQL that is never NULL. */
export const INTERRUPTED_SQL = `(error IS '${SYNC_INTERRUPTED}' OR (
  CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.cancelled') IS 1 OR json_extract(metadata, '$.stoppedReason') IS 'aborted' ELSE 0 END
  AND NOT (success IS 1 AND skipped IS 0 AND source IN (${BACKUP_SOURCES.map(source => `'${source}'`).join(", ")}))))`;
