import { foundNothingNew, skipReason } from "@shared/sync-outcome";
import { isJobTerminal, type Job, listJobs, waitForJob } from "./api";

/** Summarize a finished sync job for status toasts/labels. */
export function summarizeSyncJob(job: Job): { message: string; success: boolean } {
  if (job.status === "succeeded") {
    const result = job.result ?? {};
    if (result.skipped === true) {
      return { success: true, message: foundNothingNew(true, result.metadata) ? "No changes" : skipReason(result) ?? "Sync deferred" };
    }
    const added = typeof result.eventsAdded === "number" ? result.eventsAdded : 0;
    return { success: true, message: `Sync completed: +${added} events` };
  }
  if (job.status === "cancelled") {
    return { success: false, message: "Sync was cancelled" };
  }
  return { success: false, message: job.error ?? "Sync failed" };
}

export function summarizeInboxJob(job: Job): { message: string; success: boolean } {
  if (job.status === "succeeded") {
    const result = job.result ?? {};
    const filesProcessed =
      typeof result.filesProcessed === "number" ? result.filesProcessed : 0;
    const eventsAdded = typeof result.eventsAdded === "number" ? result.eventsAdded : 0;
    const errors = Array.isArray(result.errors) ? (result.errors as string[]) : [];

    const summary = `Processed ${filesProcessed} ${filesProcessed === 1 ? "file" : "files"}, +${eventsAdded} ${eventsAdded === 1 ? "event" : "events"}`;
    if (errors.length > 0) {
      return {
        success: false,
        message: `${summary}. ${errors.length} ${errors.length === 1 ? "error" : "errors"}. ${errors[0]}`,
      };
    }

    return {
      success: true,
      message: filesProcessed > 0 ? summary : "Processing complete (no new files)",
    };
  }
  if (job.status === "cancelled") {
    return { success: false, message: "Processing was cancelled" };
  }
  return { success: false, message: job.error ?? "Processing failed" };
}

/**
 * Wait for the worker to load a new source and finish its empty scan. Otherwise
 * it can pick up the upload before the job whose result we display.
 */
export async function waitForScan(source: string, signal: AbortSignal) {
  for (let attempt = 0; attempt < 60; attempt++) {
    signal.throwIfAborted();
    const { jobs } = await listJobs({ kind: "inbox-process", source, limit: 1 });
    const scan = jobs[0];
    if (scan) {
      if (!isJobTerminal(scan)) await waitForJob(scan.id, { signal });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error("The folder isn’t ready yet. Check the source in Sync before retrying.");
}

/** The newest imported event's day, from an inbox job's `latestEvent`. */
export function importedDay(event: unknown) {
  if (event && typeof event === "object" && "date" in event && typeof event.date === "string" &&
      "id" in event && typeof event.id === "number") {
    return { date: event.date, eventId: event.id };
  }
}
