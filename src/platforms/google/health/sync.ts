import { healthAuthStatus, healthConnection, syncGoogleHealth } from "./parser";
import type { SyncOptions, SyncResult, SyncSource } from "../../../sync/types";

export const googleHealthSyncSource: SyncSource = {
  name: "google-health",
  description: "Sync Google Health sleep, workouts, daily metrics, activity and weight",
  enabled: true,

  authStatus: healthAuthStatus,
  connection: healthConnection,

  async canSync(): Promise<string | null> {
    return healthAuthStatus() === "connected" ? null : "Connect Google Health in Sync.";
  },

  async sync(options: SyncOptions): Promise<SyncResult> {
    const startTime = Date.now();
    try {
      const stats = await syncGoogleHealth({ verbose: options.verbose, headless: true });
      return {
        source: "google-health",
        success: true,
        eventsAdded: stats.added,
        eventsUpdated: stats.updated,
        durationMs: Date.now() - startTime,
        metadata: { ...stats },
      };
    } catch (error) {
      return {
        source: "google-health",
        success: false,
        eventsAdded: 0,
        eventsUpdated: 0,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      };
    }
  },
};
