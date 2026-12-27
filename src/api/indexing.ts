import type { Database } from "bun:sqlite";
import { vecTableName } from "../embeddings/db";
import { imageCountParams, imageCountsSql } from "../embeddings/images";
import { readSearchModelProfile, type SemanticSearch } from "../embeddings/search";
import { conversationWindowProfile } from "../embeddings/windows";
import { isRecord } from "../shared/guards";
import type { IndexingStatus, IndexJob } from "../shared/indexing";
import { getSyncSourceRow, parseSyncSourceSettings } from "../sync/config";
import { parseAttachmentDescriptionsSettings } from "../sync/sources/attachment-descriptions";
import { parseEmbeddingsSyncSettings } from "../sync/sources/embeddings";

async function readTotals(search: SemanticSearch, windowSource: string | null) {
  const profile = await readSearchModelProfile(search).catch((error: unknown) => {
    console.warn("Indexing status could not open the configured search profile", error instanceof Error ? error.name : "Unknown error");
    return null;
  });
  if (!profile) return null;
  const { db, modelProfile } = profile;
  const id = modelProfile.id;
  const window = windowSource ? conversationWindowProfile(windowSource) : null;
  // Count rows in the model's actual vector tables. An interrupted insert can leave
  // an embedding_vectors record without its corresponding searchable vector.
  const totals = await db.get<NonNullable<IndexingStatus["totals"]>>(`
    SELECT (SELECT count(*) FROM ${vecTableName(id)}) AS texts,
      indexed,
      ${window ? `(SELECT count(*) FROM ${vecTableName(id, "window")} w
        JOIN embedding_vectors v ON v.id = w.rowid
        JOIN embedding_documents d ON d.id = v.document_id
        JOIN content_profiles c ON c.id = d.content_profile_id
        WHERE c.name = ? AND c.version = ?)` : "0"} AS windows, missing, otherFailures AS failed
    FROM (${imageCountsSql(id)})`,
    ...(window ? [window.name, window.version] : []), ...imageCountParams(id));
  if (!totals) throw new Error("Missing index totals");
  return totals;
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function getIndexingStatus(db: Database, scheduler: boolean, search?: SemanticSearch): Promise<IndexingStatus> {
  const latest = db.query<{ finished_at: string | null; skipped: number; guard: string | null }, [string]>(`
    SELECT finished_at, skipped, CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.guard') END AS guard
    FROM sync_log WHERE source = ? ORDER BY started_at DESC, id DESC LIMIT 1`);
  const lastRun = db.query<{ at: string; success: number; metadata: string }, [string]>(`
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) AS at, success,
      CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END AS metadata
    FROM sync_log WHERE source = ? AND skipped = 0 AND finished_at IS NOT NULL
    ORDER BY started_at DESC, id DESC LIMIT 1`);
  function job(source: string, enabled: boolean) {
    const last = latest.get(source);
    const run = lastRun.get(source);
    function state(): IndexJob["state"] {
      if (last && !last.finished_at) return "running";
      if (!enabled) return "off";
      if (!scheduler) return "scheduler-off";
      if (last?.skipped) {
        const guard = last.guard;
        return guard === "power" || guard === "network" || guard === "vision" ? guard : "deferred";
      }
      return run?.success === 0 ? "failed" : "enabled";
    }
    return { status: { state: state(), lastRun: run?.at ?? null }, metadata: run ? JSON.parse(run.metadata) as unknown : null };
  }

  const row = getSyncSourceRow("embeddings", db);
  const { status: embeddings, metadata } = job("embeddings", !!row?.enabled);
  const descriptionRow = getSyncSourceRow("attachment-descriptions", db);
  const { status: descriptions } = job("attachment-descriptions", !!descriptionRow?.enabled);
  if (descriptions.state !== "running" && descriptionRow?.enabled && typeof parseAttachmentDescriptionsSettings(parseSyncSourceSettings(descriptionRow)) === "string") {
    descriptions.state = "invalid";
  }
  const settings = parseEmbeddingsSyncSettings(row ? parseSyncSourceSettings(row) : {});
  if (embeddings.state !== "running" && row?.enabled) {
    if (typeof settings === "string") embeddings.state = "invalid";
    else if (!search) embeddings.state = "unconfigured";
  }
  const windowSource = typeof settings === "string" ? null : settings.windowSource;
  const rate = db.query<{ ms: number }, []>(`
    SELECT duration_ms * 1.0 / json_extract(metadata, '$.described') AS ms FROM sync_log
    WHERE source = 'attachment-descriptions' AND success = 1 AND skipped = 0
      AND finished_at IS NOT NULL AND duration_ms > 0 AND CASE WHEN json_valid(metadata)
        THEN json_type(metadata, '$.described') = 'integer' AND json_extract(metadata, '$.described') > 0 END
    ORDER BY started_at DESC, id DESC LIMIT 1`).get();
  return {
    embeddings, descriptions, msPerDescription: rate?.ms ?? null,
    indexImages: typeof settings !== "string" && settings.indexImages, windowSource,
    // A missing, locked or incompatible index must leave the job history visible.
    totals: search ? await readTotals(search, windowSource).catch((error: unknown) => {
      console.warn("Indexing status could not count indexed documents", error instanceof Error ? error.name : "Unknown error");
      return null;
    }) : null,
    ...batchProgress(metadata, windowSource),
  };
}

function batchProgress(metadata: unknown, windowSource: string | null) {
  const data = isRecord(metadata) ? metadata : {};
  const depth = count(data.remainingQueueDepth);
  const images = isRecord(data.images) ? data.images : {};
  const imagesRemaining = count(images.remaining);
  const indexed = count(images.indexed);
  const missing = count(images.missing);
  const failed = count(images.otherFailures);
  const windows = isRecord(data.windows) ? data.windows : {};
  const pending = count(windows.pendingConversations);
  return {
    checked: count(data.examined), changed: count(data.changed), imagesRemaining,
    imageProgress: indexed !== null && missing !== null && failed !== null && imagesRemaining !== null
      ? { indexed, missing, failed, remaining: imagesRemaining } : null,
    windowProgress: windowSource && windows.source === windowSource && pending !== null && typeof windows.caughtUp === "boolean"
      ? { pending, caughtUp: windows.caughtUp } : null,
    remaining: depth === null || (data.images !== undefined && imagesRemaining === null)
      ? null : count(depth - (imagesRemaining ?? 0)),
  };
}
