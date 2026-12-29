/**
 * Service Status API
 *
 * Provides status endpoints for monitoring the Timeline service:
 * - Service health and uptime
 * - Sync scheduler status
 * - Inbox watcher status
 * - Recent sync history
 */

import { constants } from "node:fs";
import { link, open, mkdir, rm, statfs, type FileHandle } from "fs/promises";
import { Hono, type Context } from "hono";
import { stream } from "hono/streaming";
import { bodyLimit } from "hono/body-limit";
import { collectExport, collectionRequest, partWaitMs } from "../platforms/claude/collect";
import { TIMELINE_UPLOAD_LIMIT } from "../platforms/google/location/meta";
import { matchesInboxPattern } from "../shared/inbox-upload";
import { basename, join } from "path";
import { loadConfig, resolveSourcePath } from "../config";
import { getAppStateDb } from "../db/app-state";
import type { ServiceConfig } from "../config/types";
import { getInboxReloadError } from "./service-control";
import { isAuthEnabled } from "./auth";
import { checkBrowserDownload } from "../platforms/claude/download-check";
import { tokenSourceEligible } from "./upload-tokens";
import { batchName, InvalidClaudePart, packBatch } from "../platforms/claude/batch";
import { canImportClaudeBatch, completeParts, linkLifetimeMs } from "../platforms/claude/shared/parts";
import { isHiddenInboxFile } from "../inbox/filename";
import { inboxParser, MAX_REQUEST_BODY_BYTES, streamedUploadLimit } from "../inbox/process";
import { getInboxSourceRow, overlappingInboxSources, withInboxSources } from "../inbox/sources-store";
import { enqueueJob, listJobs } from "../jobs/store";
import type { TimelineServiceStatus } from "../shared/version";
import { SYNC_SOURCES } from "../sync/sources";
import { loadSyncSourcesConfig, resolveSyncIntervalMs } from "../sync/config";
import { getRecentSyncLogs } from "../sync/log";
import type { SyncLogEntry } from "../sync/types";
import { foundNothingNew, skipReason, wasInterrupted } from "../shared/sync-outcome";
import type { LiveStatus } from "../shared/live-status";
import { runningVersionInfo } from "../version";
import { getSourceFreshness } from "./source-freshness";
import { getBackupStatus } from "./backup-status";
import { getStorageStatus } from "./storage-status";

/** Free space a streamed upload must leave on the inbox's disk. */
export const STREAMED_UPLOAD_FREE_SPACE_BYTES = 10 * 1024 * 1024 * 1024;

/** Compares an upload, already written to [candidate], with a stored file a chunk at a time. */
async function compareStoredUpload(path: string, candidate: string): Promise<"missing" | "equal" | "conflict"> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    if (error.code === "ELOOP") return null;
    throw error;
  });
  if (handle === undefined) return "missing";
  if (handle === null) return "conflict";
  const upload = await open(candidate, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== (await upload.stat()).size) return "conflict";
    const stored = Buffer.alloc(1024 * 1024);
    const uploaded = Buffer.alloc(stored.length);
    for (let position = 0; position < info.size; position += stored.length) {
      const length = Math.min(stored.length, info.size - position);
      const [a, b] = await Promise.all([readFully(handle, stored, length, position), readFully(upload, uploaded, length, position)]);
      if (a !== length || b !== length || !stored.subarray(0, length).equals(uploaded.subarray(0, length))) return "conflict";
    }
    return "equal";
  } finally {
    await Promise.all([handle.close(), upload.close()]);
  }
}

/** Reads [length] bytes at [position], or fewer only at the end of the file. */
async function readFully(handle: FileHandle, buffer: Buffer, length: number, position: number): Promise<number> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, position + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total;
}

// Check the inbox and archive and publish before the next upload for this source.
type Publication = boolean | "changed";
const tokenPublications = new Map<string, Promise<Publication>>();

async function publishInOrder(directory: string, publish: () => Promise<Publication>): Promise<Publication> {
  const previous = tokenPublications.get(directory);
  const current = previous ? previous.then(publish, publish) : publish();
  tokenPublications.set(directory, current);
  try {
    return await current;
  } finally {
    if (tokenPublications.get(directory) === current) tokenPublications.delete(directory);
  }
}

const registeredSyncSources = new Set(SYNC_SOURCES.map((source) => source.name));
const protectedSyncSources = new Set(
  SYNC_SOURCES.filter((source) => source.protectedFromUpdates).map((source) => source.name),
);

/** Whether a sync that a restart would waste is running (see SyncSource.protectedFromUpdates). */
export function isProtectedJobRunning(): boolean {
  return listJobs({ status: "running", kind: "sync" })
    .some(({ source }) => source !== null && protectedSyncSources.has(source));
}

// Service state - set by service.ts on startup
let serviceStartTime: number = Date.now();
let schedulerEnabled: boolean = false;
let startupConfig: ServiceConfig | undefined;
let watcherEnabled: boolean = false;
let watchedDirectories: string[] = [];

/** Whether the service's worker runs jobs: it starts its job runner with the scheduler or the inbox watcher. */
export function isJobRunnerRunning(): boolean {
  return schedulerEnabled || watcherEnabled;
}

/**
 * Set service state for status API
 * Called by service.ts after components are initialized
 */
export function setServiceComponents(options: {
  config?: ServiceConfig;
  startTime?: number;
  schedulerEnabled?: boolean;
  watcherEnabled?: boolean;
  watchedDirectories?: string[];
}): void {
  if (options.startTime) serviceStartTime = options.startTime;
  if (options.schedulerEnabled !== undefined) schedulerEnabled = options.schedulerEnabled;
  if ("config" in options) startupConfig = options.config;
  if (options.watcherEnabled !== undefined) watcherEnabled = options.watcherEnabled;
  if (options.watchedDirectories) watchedDirectories = options.watchedDirectories;
}

/** The config the service started with, or undefined when the API runs on its own. */
export function getStartupConfig(): ServiceConfig | undefined {
  return startupConfig;
}

export interface LastSyncRun {
  time: string;
  success: boolean;
  /** Deferred; a run that found nothing new is not (see foundNothingNew). */
  skipped: boolean;
  /** Why a deferred run was skipped. */
  skipReason: string | null;
  /** Cut short by a cancellation or restart (see wasInterrupted). */
  interrupted: boolean;
  isRunning: boolean;
  eventsAdded: number;
  eventsUpdated: number;
  error: string | null;
  durationMs: number;
}

export interface SchedulerSourceStatus {
  source: string;
  description: string;
  enabled: boolean;
  isRunning: boolean;
  intervalMs: number;
  lastRun: LastSyncRun | null;
  nextRunAt: string | null;
  /** Set for a source holding a live connection (see SyncSource.liveStatus). */
  live: LiveStatus | null;
}

export interface InboxSourceStatus {
  source: string;
  filesProcessed: number;
  totalSize: number;
  totalEvents: number;
  lastProcessed: string | null;
  lastDetectedType: string | null;
}

interface SchedulerStateRow {
  source: string;
  last_run_at: string | null;
  next_run_at: string | null;
  interval_ms: number;
  enabled: number;
}

/**
 * Get service state for status display
 */
export function getServiceState(): {
  startTime: number;
  schedulerEnabled: boolean;
  watcherEnabled: boolean;
  watchedDirectories: string[];
} {
  return {
    startTime: serviceStartTime,
    schedulerEnabled,
    watcherEnabled,
    watchedDirectories,
  };
}

/**
 * Get persisted scheduler rows that still correspond to currently configured
 * sync sources. scheduler_state is durable, so sources removed from config can
 * otherwise linger in status after a migration.
 */
export async function getSchedulerSourceStatuses(): Promise<SchedulerSourceStatus[]> {
  const appDb = getAppStateDb();
  const config = await loadConfig();
  const configuredSources = loadSyncSourcesConfig(
    appDb,
    registeredSyncSources,
  );
  const configuredSourceNames = Object.keys(configuredSources).sort();

  if (configuredSourceNames.length === 0) return [];

  const states = appDb
    .prepare("SELECT * FROM scheduler_state ORDER BY source")
    .all() as SchedulerStateRow[];
  const statesBySource = new Map(states.map((state) => [state.source, state]));

  return configuredSourceNames.map((source) => {
    const sourceConfig = configuredSources[source];
    const state = statesBySource.get(source);
    const syncSource = SYNC_SOURCES.find((candidate) => candidate.name === source);
    const intervalMs = state && !syncSource?.liveInterval
      ? state.interval_ms
      : resolveSyncIntervalMs(sourceConfig, syncSource ?? {}, config.scheduler.default_interval, appDb);
    const enabled = sourceConfig.enabled !== false;

    return {
      source,
      description: syncSource?.description ?? "Unknown source",
      enabled,
      isRunning: false,
      intervalMs,
      lastRun: getLastSyncForSource(source),
      nextRunAt: enabled && state?.next_run_at ? state.next_run_at + "Z" : null,
      live: syncSource?.liveStatus?.(appDb) ?? null,
    };
  });
}

/**
 * Get the last sync run for a source from the sync log
 */
export function getLastSyncForSource(source: string): LastSyncRun | null {
  const appDb = getAppStateDb();
  const entry = appDb
    .prepare(
      `SELECT * FROM sync_log
       WHERE source = ?
       ORDER BY started_at DESC, id DESC
       LIMIT 1`
    )
    .get(source) as SyncLogEntry | null;

  if (!entry) return null;

  // A collapsed deferral row's latest deferral is its finished_at.
  const time = entry.skipped === 1 && entry.finished_at !== null ? entry.finished_at : entry.started_at;
  const interrupted = wasInterrupted(entry);
  const skipped = entry.skipped === 1 && !interrupted && !foundNothingNew(entry.skipped, entry.metadata);
  return {
    time: time + "Z",
    success: entry.success === 1,
    skipped,
    skipReason: skipped ? skipReason(entry) : null,
    interrupted,
    isRunning: entry.finished_at === null,
    eventsAdded: entry.events_added,
    eventsUpdated: entry.events_updated,
    error: entry.error,
    durationMs: entry.duration_ms ?? 0,
  };
}

/**
 * Get inbox source statistics from processed_files table
 */
export function getInboxStats(): InboxSourceStatus[] {
  const appDb = getAppStateDb();
  const stats = appDb
    .prepare(
      `SELECT
         source,
         COUNT(*) as file_count,
         (SELECT file_size FROM processed_files p2
          WHERE p2.source = processed_files.source
          ORDER BY processed_at DESC LIMIT 1) as total_size,
         COALESCE(SUM(events_added), 0) as total_events,
         MAX(processed_at) as last_processed,
         detected_type
       FROM processed_files
       GROUP BY source
       ORDER BY source`
    )
    .all() as {
    source: string;
    file_count: number;
    total_size: number;
    total_events: number;
    last_processed: string | null;
    detected_type: string | null;
  }[];

  return stats.map((s) => ({
    source: s.source,
    filesProcessed: s.file_count,
    totalSize: s.total_size || 0,
    totalEvents: s.total_events,
    lastProcessed: s.last_processed,
    lastDetectedType: s.detected_type,
  }));
}

/**
 * Format interval in milliseconds to human-readable string
 */
export function formatInterval(ms: number): string {
  if (ms >= 24 * 60 * 60 * 1000) {
    return `${ms / (24 * 60 * 60 * 1000)}d`;
  }
  if (ms >= 60 * 60 * 1000) {
    return `${ms / (60 * 60 * 1000)}h`;
  }
  if (ms >= 60 * 1000) {
    return `${ms / (60 * 1000)}m`;
  }
  return `${ms / 1000}s`;
}

export function canCollectClaudeExports() {
  return process.platform === "darwin" && isAuthEnabled() && watcherEnabled && !!startupConfig && !getInboxReloadError();
}

let collectingSource: string | undefined;

export function collectingClaudeExport(source: string) {
  return collectingSource === source;
}

// Until expiry or a service restart, guard against reusing links and against
// a late save dialog delivering the same filename during another export.
const unfinished = new Map<string, number>();
const attempted = new Map<string, number>();

async function collectionTarget(c: Context, source: string, account: string, filename: string) {
  const target = await uploadTarget(c, source, filename, true);
  if (target instanceof Response) return target;
  const overlaps = await overlappingInboxSources(target.config, "", { local: "~/Downloads" });
  if (overlaps.some(name => target.config.inbox.sources[name].enabled !== false)) {
    return c.json({ message: "An inbox overlaps Downloads. Choose a separate folder before downloading." }, 409);
  }
  if (target.config.inbox.sources[source]?.account !== account || !canCollectClaudeExports()) {
    return c.json({ message: "The Claude inbox changed. Refresh Sync." }, 409);
  }
  return target;
}

async function startCollection(c: Context) {
  if (c.req.header("X-Timeline-Collect") !== "1" || c.get("uploadSources")) {
    return c.json({ message: "Use Download and import in Sync." }, 403);
  }
  const parsed = collectionRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ message: "Invalid Claude export. Choose the original manifest." }, 400);
  if (!canCollectClaudeExports()) return c.json({ message: "Automatic downloads require an authenticated Mac with the inbox enabled." }, 400);
  const { source, account, parts, expires } = parsed.data;
  if (expires <= Date.now() || expires > Date.now() + linkLifetimeMs) return c.json({ message: "Check the export date. Links expire within 24 hours." }, 400);
  const target = await collectionTarget(c, source, account, `claude-batch-${"0".repeat(64)}.zip`);
  if (target instanceof Response) return target;
  if (collectingSource) return c.json({ message: "Another Claude download is in progress on this Mac." }, 409);
  for (const map of [attempted, unfinished]) {
    for (const [key, until] of map) if (until <= Date.now()) map.delete(key);
  }
  const keys = parts.map(part => new Bun.CryptoHasher("sha256").update(part.url).digest("hex"));
  if (keys.some(key => attempted.has(key))) return c.json({ message: "Already started this export. Use the ZIPs in Downloads." }, 409);
  if (parts.some(part => unfinished.has(part.filename))) {
    return c.json({ message: "An earlier download may still finish. Select the ZIPs manually for this export." }, 409);
  }
  collectingSource = source;
  c.header("Content-Type", "application/x-ndjson");
  c.header("Cache-Control", "no-store");
  return stream(c, async out => {
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, c.req.raw.signal, AbortSignal.timeout(parts.length * partWaitMs + 60_000)]);
    out.onAbort(() => stop.abort());
    // Keep the response alive across the service’s 30-second idle timeout.
    const heartbeat = setInterval(() => void out.writeln(""), 10000);
    try {
      const result = await collectExport(parsed.data, signal, async index => {
        if (index) unfinished.delete(parts[index - 1].filename);
        if (index < keys.length) {
          attempted.set(keys[index], expires);
          unfinished.set(parts[index].filename, expires);
        }
        await out.writeln(JSON.stringify({ index }));
      }, async (filename, write) => {
        const current = await collectionTarget(c, source, account, filename);
        if (current instanceof Response || current.targetDir !== target.targetDir) {
          throw new InvalidClaudePart("The Claude inbox changed. Refresh Sync and select the downloaded ZIPs.");
        }
        signal.throwIfAborted();
        return storeUpload(c, current, write, signal);
      });
      await out.writeln(JSON.stringify(await result.json()));
    } catch (error) {
      const message = error instanceof InvalidClaudePart ? error.message
        : "Automatic download stopped. Check Downloads on the Mac and select the ZIPs manually.";
      await out.writeln(JSON.stringify({ success: false, message }));
    } finally {
      clearInterval(heartbeat);
      collectingSource = undefined;
    }
  });
}

let nextDownloadCheck = 0;
const downloadMessages = {
  verified: "Timeline verified the test ZIP in Downloads. You can delete it. You can now try Download and import.",
  missing: "No matching ZIP appeared in Downloads. Check for a save prompt, automatic extraction or a different download folder.",
  unrequested: "The Mac’s browser never requested the test ZIP. Check whether the browser opened or needs a profile selection.",
};

export const statusRoutes = new Hono()
  .post("/api/inbox/claude/collect", bodyLimit({ maxSize: 96 * 1024, onError: c => c.json({ message: "Export list too large. Select ZIPs manually." }, 413) }), startCollection)
  .post("/api/inbox/claude/download-check", async c => {
    if (c.req.header("X-Timeline-Download-Check") !== "1" || c.get("uploadSources")) {
      return c.json({ message: "Use the download check in Sync." }, 400);
    }
    if (process.platform !== "darwin" || !isAuthEnabled()) {
      return c.json({ message: "This check requires a Mac running Timeline with authentication enabled." }, 400);
    }
    if (performance.now() < nextDownloadCheck) {
      return c.json({ message: "Wait a minute before starting another check." }, 429);
    }
    nextDownloadCheck = Infinity;
    try {
      const outcome = await checkBrowserDownload(c.req.raw.signal);
      return c.json({ message: downloadMessages[outcome] });
    } catch (error) {
      if (c.req.raw.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      const code = (error as NodeJS.ErrnoException)?.code;
      const denied = code === "EPERM" || code === "EACCES";
      console.error(JSON.stringify({ event: "claude.download-check.failed", reason: denied ? "permission" : "browser-or-file" }));
      return c.json({ message: denied
        ? "Timeline couldn’t access the test file. Check Downloads permissions on the Mac."
        : "Timeline couldn’t open the browser or read the test ZIP on the Mac. You can still select ZIPs manually." }, 503);
    } finally {
      nextDownloadCheck = performance.now() + 60000;
    }
  })

  // Main status endpoint - comprehensive service status
  .get("/api/status", async (c) => {
    // Get scheduler status from database (scheduler runs in worker thread)
    const schedulerSources = schedulerEnabled ? await getSchedulerSourceStatuses() : [];

    // Get inbox stats
    const inboxStats = getInboxStats();

    // Active jobs (queued + running) — lets the UI show queue depth at a glance
    // without each card polling, and surfaces backups (scheduler enqueueing
    // faster than the runner drains).
    const queue = listJobs({ status: ["queued", "running"], limit: 200 });

    return c.json({
      service: {
        uptime: Math.floor((Date.now() - serviceStartTime) / 1000),
        startedAt: new Date(serviceStartTime).toISOString(),
        version: runningVersionInfo,
      } satisfies TimelineServiceStatus,
      scheduler: {
        enabled: schedulerEnabled,
        sources: schedulerSources,
      },
      inbox: {
        enabled: watcherEnabled,
        watchedDirs: watchedDirectories,
        sources: inboxStats,
      },
      queue,
      // Newest event per source and whether it has gone quiet; a few dozen index seeks per source.
      freshness: getSourceFreshness(),
    });
  })

  .get("/api/status/backups", async (c) => {
    c.header("Cache-Control", "private, no-store");
    // R2 stores load settings per operation. The scheduler keeps its startup interval.
    const config = await loadConfig();
    const status = getBackupStatus(getAppStateDb(), {
      ...config,
      scheduler: startupConfig?.scheduler ?? config.scheduler,
    }, schedulerEnabled);
    // Open tabs running the previous client poll this route and cannot render unknown job IDs.
    if (c.req.query("history") !== "1") status.jobs = status.jobs.filter(job => job.source !== "backup-history");
    return c.json(status);
  })

  // Sync history endpoint
  .get("/api/status/sync-history", (c) => {
    const query = c.req.query();
    const appDb = getAppStateDb();
    const limit = Math.min(parseInt(query.limit ?? "20"), 100);
    const entries = getRecentSyncLogs(appDb, query.source, limit);
    return c.json({ entries, count: entries.length });
  })

  // Manual sync trigger endpoint — enqueues a `sync` job and returns its id.
  // The runner picks it up; clients poll /api/jobs/:id for completion.
  .post("/api/status/trigger-sync", async (c) => {
    try {
      const body = await c.req.json().catch(() => null);
      const source = body && typeof body === "object" && "source" in body ? body.source : undefined;

      if (!source || typeof source !== "string") {
        return c.json(
          { success: false, message: "Missing source parameter" },
          400
        );
      }

      if (!registeredSyncSources.has(source)) {
        return c.json({ success: false, message: `Unknown sync source: ${source}` }, 404);
      }

      const outcome = enqueueJob({
        kind: "sync",
        source,
        dedupeKey: `sync:${source}`,
        trigger: "manual",
      });

      return c.json({
        success: true,
        jobId: outcome.jobId,
        deduped: outcome.deduped,
        message: outcome.deduped
          ? `Sync already queued or running (job #${outcome.jobId})`
          : `Sync queued (job #${outcome.jobId})`,
      });
    } catch (error) {
      return c.json(
        {
          success: false,
          message: error instanceof Error ? error.message : "Failed to queue sync",
        },
        500
      );
    }
  })

  // Storage status (ZFS, disk, database)
  .get("/api/status/storage", async (c) => {
    return c.json(await getStorageStatus());
  })

  // GET endpoint for triggering syncs from markdown links — enqueues, redirects.
  .get("/api/status/trigger-sync", async (c) => {
    const source = c.req.query("source");
    if (source) {
      if (!registeredSyncSources.has(source)) {
        return c.json({ success: false, message: `Unknown sync source: ${source}` }, 404);
      }
      try {
        enqueueJob({
          kind: "sync",
          source,
          dedupeKey: `sync:${source}`,
          trigger: "manual",
        });
      } catch (error) {
        console.error("trigger-sync (GET) enqueue failed:", error);
      }
    }
    return c.redirect("/status");
  })

  // File upload to inbox
  .post("/api/inbox/upload", async (c) => {
    if (!watcherEnabled) return watcherDisabled(c);
    const body = await c.req.parseBody();
    const file = body.file;
    const sourceName = body.source;

    const parts = body["claudeParts[]"];
    if (parts) {
      if (c.get("uploadSources")) return c.json({ error: "forbidden" }, 403);
      if (file || typeof sourceName !== "string" || !Array.isArray(parts)
        || !parts.every((part): part is File => part instanceof File && part.size > 0)
        || !completeParts(parts.map(part => part.name)) || body.expected !== parts.map(part => part.name).sort().join(",")) {
        return c.json({ success: false, message: "Choose every ZIP listed for import exactly once." }, 400);
      }
      const target = await uploadTarget(c, sourceName, await batchName(parts), true);
      if (target instanceof Response) return target;
      try {
        return await storeUpload(c, target, path => packBatch(parts, path));
      } catch (error) {
        if (error instanceof InvalidClaudePart) return c.json({ success: false, message: error.message }, 400);
        throw error;
      }
    }

    if (!file || !(file instanceof File)) {
      return c.json({ success: false, message: "No file provided" }, 400);
    }

    if (!sourceName || typeof sourceName !== "string") {
      return c.json({ success: false, message: "Missing source parameter" }, 400);
    }

    const target = await uploadTarget(c, sourceName, basename(file.name));
    if (target instanceof Response) return target;
    if (typeof body.expectedUpdatedAt === "string") target.expectedUpdatedAt = body.expectedUpdatedAt;
    return storeUpload(c, target, (path) => Bun.write(path, file).then(() => {}));
  })

  .put("/api/inbox/upload/:source/:filename", (c) => {
    if (!c.get("uploadSources")) return c.json({ error: "token_required" }, 403);
    return streamUpload(c, c.req.param("source"), c.req.param("filename"));
  })
  .put("/api/inbox/upload", (c) => {
    let filename: string;
    try {
      filename = decodeURIComponent(c.req.header("X-Timeline-Filename") ?? "");
    } catch {
      return c.json({ success: false, message: "Invalid filename" }, 400);
    }
    return streamUpload(c, c.req.header("X-Timeline-Source") ?? "", filename);
  });

async function streamUpload(c: Context, source: string, filename: string) {
  if (!watcherEnabled) return watcherDisabled(c);
  const declared = c.req.header("Content-Length");
  if (!declared || !/^\d+$/.test(declared) || c.req.header("Transfer-Encoding")) {
    return c.json({ error: "length_required" }, 411);
  }
  const length = Number(declared);
  // Over every parser's limit, refused before the source is looked up.
  if (length > MAX_REQUEST_BODY_BYTES) return c.json({ error: "upload_too_large" }, 413);
  const target = await uploadTarget(c, source, filename);
  if (target instanceof Response) return target;
  const parser = target.config.inbox.sources[target.sourceName]?.parser ?? "";
  if (!target.scope) {
    if (!length || parser !== "google-timeline" || !filename.toLowerCase().endsWith(".json") || filename.includes("\0")) {
      return c.json({ success: false, message: "Choose a Google Timeline JSON export." }, 400);
    }
    target.expectedUpdatedAt = c.req.header("X-Timeline-Updated-At");
  }
  const limit = target.scope ? streamedUploadLimit(parser) : TIMELINE_UPLOAD_LIMIT;
  if (length > limit) return c.json({ error: "upload_too_large" }, 413);
  // Every upload stays in the inbox or archive, so a stream of them must not fill the disk timeline.db is on.
  const { bavail, bsize } = await statfs(target.targetDir);
  if (bavail * bsize - length < STREAMED_UPLOAD_FREE_SPACE_BYTES) {
    return c.json({
      error: "insufficient_storage",
      ...(!target.scope && { message: "There isn’t enough space on the host for this upload." }),
    }, 507);
  }
  return storeUpload(c, target, async (path) => {
    const handle = await open(path, "wx");
    let written = 0;
    try {
      for await (const chunk of c.req.raw.body ?? []) {
        written += chunk.length;
        if (written > length) break;
        // A write may take only part of a chunk.
        for (let offset = 0; offset < chunk.length;) {
          const { bytesWritten } = await handle.write(chunk, offset);
          if (bytesWritten === 0) throw new Error("Upload write made no progress");
          offset += bytesWritten;
        }
      }
    } finally {
      await handle.close();
    }
    if (written !== length) throw new Error(`Upload body was ${written} bytes, not ${length}`);
  });
}

function watcherDisabled(c: Context) {
  return c.json({ success: false, message: "Inbox watcher is not enabled — uploaded files would not be processed" }, 400);
}

interface UploadTarget { expectedUpdatedAt?: string; scope?: string[]; config: ServiceConfig; sourceName: string; filename: string; targetDir: string }

function validUploadName(filename: string) {
  return !!filename && basename(filename) === filename && !filename.includes("..") && !isHiddenInboxFile(filename);
}

/** Checks an upload's source and name, and makes the source's directory; a refusal comes back as a response. */
export async function uploadTarget(c: Context, sourceName: string, filename: string, claudeBatch = false): Promise<UploadTarget | Response> {
  if (!validUploadName(filename)) {
    return c.json({ success: false, message: "Invalid filename" }, 400);
  }

  const scope = c.get("uploadSources");
  // The watcher uses the startup TOML together with the currently stored sources.
  const baseConfig = scope ? startupConfig : startupConfig ?? await loadConfig();
  if (!baseConfig) throw new Error("Watcher startup configuration is missing");
  const config = withInboxSources(getAppStateDb(), baseConfig);
  if (scope) {
    if (!scope.includes(sourceName)) return c.json({ error: "source_out_of_scope" }, 403);
    if (!await tokenSourceEligible(config, sourceName)) return c.json({ error: "source_not_token_eligible" }, 403);
  }
  const sourceConfig = config.inbox.sources[sourceName];
  if (!sourceConfig) {
    return c.json({ success: false, message: `Unknown inbox source: ${sourceName}` }, 400);
  }

  if (sourceConfig.enabled === false) {
    return c.json({ success: false, message: `Inbox source "${sourceName}" is disabled` }, 400);
  }

  if (claudeBatch && !canImportClaudeBatch(sourceConfig)) {
    return c.json({ success: false, message: "Choose a local Claude inbox with an account." }, 400);
  }
  const extension = inboxParser(sourceConfig.parser)?.uploadExtension;
  if (extension && !filename.toLowerCase().endsWith(extension)) {
    return c.json({ success: false, message: `Only ${extension} files can be uploaded to this source` }, 400);
  }

  // Validate filename against source patterns
  const patterns = sourceConfig.patterns ?? ["*"];
  const matchesPattern = patterns.some((pattern) => {
    if (scope && !new Bun.Glob(pattern).match(filename)) return false;
    return matchesInboxPattern(filename, pattern);
  });
  if (!matchesPattern) {
    return c.json(
      { success: false, message: `File "${filename}" does not match accepted patterns: ${patterns.join(", ")}` },
      400
    );
  }

  const targetDir = resolveSourcePath(config, sourceConfig);
  await mkdir(targetDir, { recursive: true });
  return { scope, config, sourceName, filename, targetDir };
}

/**
 * Writes an upload to a hidden temporary file beside its destination, then publishes it, and
 * enqueues an inbox-process job directly so uploads do not depend on a separate fs.watch event.
 * An upload never replaces a different file of the same name in the source's folder, which may hold
 * the owner's other files, or its archive.
 */
export async function storeUpload(c: Context, target: UploadTarget, write: (path: string) => Promise<void>, signal?: AbortSignal) {
  const { scope, config, sourceName, filename, targetDir } = target;
  const targetPath = join(targetDir, filename);
  const tempPath = join(targetDir, `.upload-${crypto.randomUUID()}.tmp`);
  const publish = async (): Promise<Publication> => {
    const stored = config.inbox.archive_path
      ? [targetPath, join(config.inbox.archive_path, sourceName, filename)] : [targetPath];
    let identical = false;
    for (const path of stored) {
      const result = await compareStoredUpload(path, tempPath);
      if (result === "conflict") return false;
      if (result === "equal") identical = true;
    }
    signal?.throwIfAborted();
    if (target.expectedUpdatedAt !== undefined && getInboxSourceRow(getAppStateDb(), sourceName)?.updatedAt !== target.expectedUpdatedAt) {
      return "changed";
    }
    if (identical) return true;
    // A link never replaces a file another writer, such as Taildrop, put there since the check.
    try {
      await link(tempPath, targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return (await compareStoredUpload(targetPath, tempPath)) === "equal";
    }
    return true;
  };
  let accepted;
  try {
    await write(tempPath);
    if (config.inbox.sources[sourceName]?.parser === "spotify-history") {
      const { hasSpotifyHistory } = await import("../inbox/zip-handlers");
      const { SPOTIFY_HISTORY_DIR } = await import("../platforms/spotify/parser");
      const listing = await Bun.$`unzip -Z1 ${tempPath}`.quiet().nothrow();
      if (listing.exitCode !== 0 || !hasSpotifyHistory(listing.text().split("\n"), SPOTIFY_HISTORY_DIR)) {
        return c.json({ success: false, message: "Choose the Extended Streaming History ZIP from Spotify." }, 400);
      }
    }
    accepted = await publishInOrder(targetDir, publish);
  } finally {
    await rm(tempPath, { force: true });
  }
  if (accepted === "changed") {
    return c.json({ success: false, message: "This source changed. Check the folder and account in Sync before uploading." }, 409);
  }
  if (!accepted) {
    return c.json({
      error: "filename_in_use",
      ...(scope ? {} : { success: false, message: `A different file named "${filename}" is already in this source's folder or archive. Rename yours and upload it again` }),
    }, 409);
  }

  const outcome = enqueueJob({
    kind: "inbox-process",
    source: sourceName,
    dedupeKey: `inbox-process:${sourceName}`,
    trigger: "upload",
  });

  return c.json({
    success: true,
    filename,
    jobId: outcome.jobId,
    deduped: outcome.deduped,
    message: outcome.deduped
      ? `File uploaded; processing already queued (job #${outcome.jobId})`
      : `File uploaded; processing queued (job #${outcome.jobId})`,
  });
}
