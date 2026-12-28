import { isRecord } from "./guards";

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
 * A skipped run that made requests (`metadata.requests`) ran and found nothing
 * new, such as a quiet Discord DM pass; any other skip was deferred without
 * running. Both are recorded as skips so quiet runs fold hourly (see
 * recordSkippedSync).
 */
export function foundNothingNew(skipped: boolean | number, metadata: unknown): boolean {
  if (!skipped) return false;
  const parsed = parseMetadata(metadata);
  return isRecord(parsed) && typeof parsed.requests === "number" && parsed.requests > 0;
}

/** Why a run was skipped: a guard's or source's `metadata.skipReason`, else canSync's message. */
export function skipReason(run: { error?: string | null; metadata?: unknown }): string | null {
  const parsed = parseMetadata(run.metadata);
  return isRecord(parsed) && typeof parsed.skipReason === "string" ? parsed.skipReason : run.error ?? null;
}

/** foundNothingNew for a sync_log row, as SQL that is never NULL. */
export const FOUND_NOTHING_NEW_SQL =
  "(skipped = 1 AND COALESCE(CASE WHEN json_valid(metadata) AND json_type(metadata, '$.requests') IN ('integer', 'real') THEN json_extract(metadata, '$.requests') END > 0, 0))";
