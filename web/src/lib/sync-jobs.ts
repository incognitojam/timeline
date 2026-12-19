import { foundNothingNew } from "@shared/sync-outcome";
import type { Job } from "./api";

/** Summarize a finished sync job for status toasts/labels. */
export function summarizeSyncJob(job: Job): { message: string; success: boolean } {
  if (job.status === "succeeded") {
    const result = job.result ?? {};
    if (result.skipped === true) {
      return { success: true, message: foundNothingNew(true, result.metadata) ? "No changes" : "Sync deferred" };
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
