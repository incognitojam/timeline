#!/usr/bin/env bun
/**
 * Scheduler Worker Thread
 *
 * Runs in a separate Bun Worker thread to keep the API event loop responsive.
 * The worker:
 * - Runs the sync scheduler (decides when to enqueue sync jobs)
 * - Runs the inbox file watcher (enqueues inbox-process jobs on stable files)
 * - Runs the job runner (claims queued jobs and dispatches them)
 * - Runs the live Google Messages listener (stores pushed messages)
 *
 * Sync and import requests are durable jobs in app-state.db. Short interactive
 * requests use a reply port and carry a deadline.
 *
 * Architecture:
 * ```
 * Main Process (API)              Worker Thread
 * ├── API Server                  ├── Sync Scheduler  (enqueues sync jobs)
 * └── App State DB (read/write)   ├── Inbox Watcher   (enqueues inbox-process jobs)
 *                                 ├── Job Runner      (claims + executes jobs)
 *                                 ├── Google Messages live listener (shares the runner's local-work gate)
 *                                 └── Timeline DB     (write only)
 * ```
 */

import { createReactionBackfill } from "../platforms/discord/backfill-worker";
import { BackfillError } from "../platforms/discord/reaction-backfill";
import type { BackfillCommand } from "../platforms/discord/shared/backfill";
import { parentPort, type MessagePort } from "worker_threads";
import { loadConfig, type ServiceConfig } from "../config";
import { Scheduler } from "./index";
import { InboxWatcher } from "../inbox/watcher";
import { JobRunner, type JobHandler } from "../jobs/runner";
import { LocalWorkGate } from "../jobs/local-work";
import { refreshContactPhoto } from "../media/contact-photos";
import { GoogleMessagesLive } from "../platforms/google-messages/live";
import { googleMessagesSyncSource } from "../platforms/google-messages/sync";
import type { Job, JobKind } from "../jobs/types";
import { syncJobResult } from "./job-result";
import { startSyncAlerts } from "./sync-alerts";
import { GMAIL_CHECK_MS } from "../platforms/google/gmail/subscription";
import { minuteCheck } from "./minute-check";
import { deliverGmailSubscriptions, deliverSubscriptions } from "../workspaces/subscriptions";
import { backupHistorySyncSource } from "../sync/sources/backup-history";
import { attachmentDescriptionsSyncSource } from "../sync/sources/attachment-descriptions";
import { whatsappMacSyncSource } from "../platforms/whatsapp/sync";
import { discordDmsSyncSource } from "../platforms/discord/dm-pass";
import { discordServersSyncSource } from "../platforms/discord/server-pass";
import { refreshTargetOf, runRefreshJob } from "../sync/refresh";
import { lowerThreadToBackground } from "../lib/background-priority";
import { getAppStateDb } from "../db/app-state";
import { inboxSourceNeedsSweep, withInboxSources } from "../inbox/sources-store";
import { startWorkspaces } from "../workspaces/refresh";
import { getDb } from "../db/schema";
import { runTranscribeJob } from "../platforms/call-recordings/transcribe/job";

interface WorkerMessage {
  type:
    | "status"
    | "init"
    | "sync-config-changed"
    | "inbox-config-changed"
    | "shutdown";
  details?: Record<string, unknown>;
  config?: ServiceConfig;
  options?: { workspaces?: boolean; verbose?: boolean; stopTimeoutMs?: number };
}

let workspaces: ReturnType<typeof startWorkspaces> | undefined;
let stopSyncAlerts: ReturnType<typeof startSyncAlerts>;
let stopSubscriptions: ReturnType<typeof minuteCheck> | undefined;
let stopGmailSubscriptions: ReturnType<typeof minuteCheck> | undefined;
let scheduler: Scheduler | null = null;
let watcher: InboxWatcher | null = null;
let runner: JobRunner | null = null;
/** The config the worker started with; inbox sources are re-read from app-state.db on reload. */
let startedConfig: { config: ServiceConfig; verbose: boolean } | null = null;
let inboxReload: Promise<void> = Promise.resolve();
/** Settles once the init message has been handled; reloads wait for it so they never race startComponents. */
let initialized: Promise<void> = Promise.resolve();
let googleMessagesLive: GoogleMessagesLive | null = null;
let isShuttingDown = false;
const STOP_TIMEOUT_MS = 30_000;

function sendMessage(message: WorkerMessage): void {
  if (parentPort) {
    parentPort.postMessage(message);
  }
}

function buildHandlers(
  currentScheduler: Scheduler | null,
): Partial<Record<JobKind, JobHandler>> {
  return {
    sync: async (job, signal, localWork) => {
      if (!currentScheduler) {
        throw new Error("Scheduler not initialized");
      }
      if (!job.source) {
        throw new Error("sync job is missing `source`");
      }
      const target = refreshTargetOf(job);
      const result = target
        ? await runRefreshJob(job.source, target, signal)
        : await currentScheduler.runNow(job.source, job.id, signal, job.trigger, localWork);
      if (!result.success) {
        throw new Error(result.error || "Sync failed");
      }
      return syncJobResult(result);
    },
    "inbox-process": async (job: Job, signal: AbortSignal) => {
      // The watcher in force when the job starts: a reload replaces it.
      const currentWatcher = watcher;
      if (!currentWatcher) {
        throw new Error("Inbox watcher not initialized");
      }
      if (!job.source) {
        throw new Error("inbox-process job is missing `source`");
      }
      const result = await currentWatcher.runProcessJob(job.source, {
        signal,
        jobId: job.id,
      });

      // Hard failure only when nothing made it through. Per-file errors when
      // some files succeeded are surfaced in the job result, not by failing
      // the whole job — otherwise successfully-processed files in the same
      // batch become invisible in the UI.
      if (result.filesProcessed === 0 && result.errors.length > 0) {
        throw new Error(result.errors.join("; "));
      }
      return {
        source: result.source,
        filesProcessed: result.filesProcessed,
        filesSkipped: result.filesSkipped,
        filesWaiting: result.filesWaiting,
        latestEvent: result.latestEvent,
        eventsAdded: result.eventsAdded,
        eventsUpdated: result.eventsUpdated,
        errors: result.errors,
      };
    },
    transcribe: async (job: Job, signal: AbortSignal) => {
      const runId = job.payload.runId;
      if (typeof runId !== "number") throw new Error("transcribe job is missing `runId`");
      const db = getDb();
      try {
        return await runTranscribeJob(db, runId, signal);
      } finally {
        db.close();
      }
    },
  };
}

async function startComponents(startupConfig: ServiceConfig, verbose: boolean, exportWorkspaces = false): Promise<void> {
  // A restarted worker gets the service's startup config; sources edited since live in app-state.db.
  const config = withInboxSources(getAppStateDb(), startupConfig);
  startedConfig = { config: startupConfig, verbose };
  try {
    if (config.scheduler.enabled) {
      scheduler = new Scheduler(config, { verbose });
      await scheduler.start();
      console.log("[Worker] Scheduler started");
    }

    if (config.inbox.watch_enabled) {
      watcher = new InboxWatcher(config, { verbose });
      await watcher.start();
      console.log("[Worker] Inbox watcher started");
    }

    if (exportWorkspaces) {
      workspaces = startWorkspaces(config.database.path, getAppStateDb(), localWork,
        spaces => parentPort?.postMessage({ type: "workspaces", spaces }));
    }

    // Start the job runner whenever we have anything that produces or consumes jobs.
    if (scheduler || watcher) {
      runner = new JobRunner({
        verbose,
        handlers: buildHandlers(scheduler),
        overlapSyncSources: [
          backupHistorySyncSource.name,
          attachmentDescriptionsSyncSource.name,
          discordDmsSyncSource.name,
          discordServersSyncSource.name,
          whatsappMacSyncSource.name,
        ],
        localWork,
      });
      runner.start();
      console.log("[Worker] Job runner started");
      if (scheduler) {
        // Backup jobs load R2 settings per run. The scheduler keeps its startup interval.
        const alertConfig = async () => ({ ...await loadConfig(), scheduler: config.scheduler });
        stopSyncAlerts = startSyncAlerts(getAppStateDb(), alertConfig, process.env.TIMELINE_SYNC_ALERT_WEBHOOK);
        stopSubscriptions = minuteCheck(signal => deliverSubscriptions(signal, config.server.public_url), "[Worker] Could not check T3 subscriptions");
        stopGmailSubscriptions = minuteCheck(signal => deliverGmailSubscriptions(signal, config.server.public_url), "[Worker] Could not check Gmail subscriptions", GMAIL_CHECK_MS);
        // Its pushes are sync work, and its catch-up passes are sync jobs.
        googleMessagesLive = new GoogleMessagesLive({
          localWork,
          onConnectionChange: () => scheduler?.refreshInterval(googleMessagesSyncSource.name),
        });
        googleMessagesLive.start();
      }
    }
  } catch (error) {
    await stopComponents(STOP_TIMEOUT_MS);
    throw error;
  }
}

/**
 * Restarts the inbox watcher with the stored sources. The new watcher starts
 * before the old one stops, so a failure leaves the old one watching, and it
 * takes over files the old one was waiting on to settle. A job already running
 * finishes with the watcher it started with.
 */
async function reloadInboxSources(): Promise<void> {
  if (!startedConfig?.config.inbox.watch_enabled || isShuttingDown) return;
  const { verbose } = startedConfig;
  const next = withInboxSources(getAppStateDb(), startedConfig.config);
  const previous = watcher;
  const replacement = new InboxWatcher(next, { verbose });
  await replacement.start();
  if (isShuttingDown) {
    replacement.stop();
    return;
  }
  const before = previous?.sources() ?? {};
  if (previous) {
    replacement.adoptPendingFiles(previous);
    previous.stop();
  }
  watcher = replacement;
  for (const [name, source] of Object.entries(next.inbox.sources)) {
    if (inboxSourceNeedsSweep(before[name], source)) replacement.enqueueProcess(name, "manual");
  }
  console.log("[Worker] Inbox sources reloaded");
}

async function stopComponents(stopTimeoutMs: number): Promise<{ schedulerOk: boolean }> {
  workspaces?.stop();
  workspaces = undefined;
  // Together, within one budget: the runner's jobs are interrupted (and
  // requeued) while the listener stops serve, which ends any pass they run.
  await Promise.all([
    stopSyncAlerts?.(),
    stopSubscriptions?.(),
    stopGmailSubscriptions?.(),
    runner?.stop(stopTimeoutMs).catch((error) => {
      console.error("[Worker] Job runner stop error:", error);
    }),
    googleMessagesLive?.stop().catch((error) => {
      console.error("[Worker] Google Messages listener stop error:", error);
    }),
  ]);
  runner = null;
  stopSyncAlerts = undefined;
  stopSubscriptions = undefined;
  stopGmailSubscriptions = undefined;
  googleMessagesLive = null;

  let schedulerOk = true;
  if (scheduler) {
    try {
      schedulerOk = await scheduler.stopAndWait({ abort: true, timeoutMs: stopTimeoutMs });
    } catch (error) {
      console.error("[Worker] Scheduler stop error:", error);
      schedulerOk = false;
    }
    if (schedulerOk) {
      scheduler = null;
      console.log("[Worker] Scheduler stopped");
    }
  }

  if (watcher) {
    watcher.stop();
    watcher = null;
    console.log("[Worker] Inbox watcher stopped");
  }

  return { schedulerOk };
}

async function initializeWorker(config: ServiceConfig, options: { verbose?: boolean; workspaces?: boolean } = {}): Promise<void> {
  console.log("[Worker] Initializing scheduler worker");

  try {
    // Syncs and imports run on the efficiency cores, leaving the API thread at normal priority.
    lowerThreadToBackground();
    await startComponents(config, options.verbose ?? false, options.workspaces);
    sendMessage({ type: "status", details: { status: "ready" } });
  } catch (error) {
    console.error("[Worker] Initialization error:", error);
    sendMessage({
      type: "status",
      details: {
        status: "init-error",
        error: `Worker initialization failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    });
  }
}

const localWork = new LocalWorkGate();
const backfill = createReactionBackfill(localWork);
const shutdownController = new AbortController();
let photoDb: ReturnType<typeof getDb> | undefined;

type WorkerRequest = WorkerMessage
  | { type: "discord-backfill"; cmd: BackfillCommand; port: MessagePort; deadline: number }
  | { type: "contact-photo"; contactId: number; identityId?: number; port: MessagePort; deadline: number };

if (parentPort) {
  parentPort.on("message", async (message: WorkerRequest) => {
    if (message.type === "contact-photo") {
      try {
        await initialized;
        const remaining = message.deadline - Date.now();
        if (remaining <= 0 || isShuttingDown || !startedConfig) return;
        const signal = AbortSignal.any([shutdownController.signal, AbortSignal.timeout(remaining)]);
        photoDb ??= getDb();
        await refreshContactPhoto(photoDb, message.contactId, localWork, signal, message.identityId);
      } catch {
        if (!isShuttingDown && Date.now() < message.deadline) console.warn("[Worker] Contact photo refresh unavailable");
      } finally {
        if (Date.now() < message.deadline) message.port.postMessage(null);
        message.port.close();
      }
      return;
    }
    if (message.type === "discord-backfill") {
      const { cmd, port } = message;
      try {
        await initialized;
        if (Date.now() >= message.deadline) throw new BackfillError("Request expired. Try again.");
        if (isShuttingDown || !startedConfig) throw new BackfillError("The sync worker is unavailable.");
        port.postMessage(cmd.action === "access"
          ? await backfill.access(cmd.guild, { deadline: message.deadline, signal: shutdownController.signal })
          : backfill.command(cmd));
      } catch (error) {
        port.postMessage({ error: error instanceof BackfillError ? error.message : "Could not process the backfill request." });
      } finally {
        port.close();
      }
      return;
    }
    console.log("[Worker] Received message:", message.type);

    switch (message.type) {
      case "init": {
        if (message.config) {
          initialized = initializeWorker(message.config, message.options);
          await initialized;
        }
        break;
      }

      case "sync-config-changed": {
        backfill.settingsChanged();
        if (!scheduler) break;
        try {
          await scheduler.reloadSyncConfig();
          await googleMessagesLive?.reconcile();
          sendMessage({ type: "status", details: { status: "sync-config-changed" } });
        } catch (error) {
          console.error("[Worker] Sync config apply error:", error);
          sendMessage({
            type: "status",
            details: {
              status: "sync-config-error",
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        break;
      }

      case "inbox-config-changed": {
        inboxReload = inboxReload.then(async () => {
          await initialized;
          try {
            await reloadInboxSources();
            sendMessage({ type: "status", details: { status: "inbox-config-changed" } });
          } catch (error) {
            console.error("[Worker] Inbox config apply error:", error);
            sendMessage({
              type: "status",
              details: { status: "inbox-config-error", error: error instanceof Error ? error.message : String(error) },
            });
          }
        });
        await inboxReload;
        break;
      }

      case "shutdown": {
        await shutdown("worker shutdown request");
        process.exit(0);
        break;
      }
    }
  });

  parentPort.on("error", (error) => {
    console.error("[Worker] Parent port error:", error);
  });

  parentPort.on("exit", () => {
    console.log("[Worker] Parent port closed, exiting");
    process.exit(1);
  });
}

async function shutdown(reason: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  shutdownController.abort();
  const stopped = backfill.stop();

  console.log(`[Worker] Shutting down (${reason})`);

  await Promise.all([stopped, stopComponents(STOP_TIMEOUT_MS)]);
  photoDb?.close();

  sendMessage({ type: "status", details: { status: "shutdown" } });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));

export const workerTestHooks = {
  buildHandlers,
  startComponents,
  reloadInboxSources,
  stopComponents,
  getWatchedSources: () => watcher?.getWatchedDirectories() ?? [],
  getComponentState: () => ({
    schedulerRunning: Boolean(scheduler),
    watcherRunning: Boolean(watcher),
    runnerRunning: Boolean(runner),
    googleMessagesLiveRunning: Boolean(googleMessagesLive),
  }),
};
process.on("SIGINT", () => shutdown("SIGINT"));

console.log("[Worker] Ready, waiting for init message from main thread");
