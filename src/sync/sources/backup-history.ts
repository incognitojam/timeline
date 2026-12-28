import { resolve } from "node:path";
import { backupHistory, repositoryEnvironment } from "../../backup/history";
import { loadConfig } from "../../config";
import { getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { getHostDbPath, getTimelineDbPath } from "../../db/paths";
import { NETWORK_GUARD_CONFIG_FIELDS } from "../network-guard";
import type { SyncSource } from "../types";

const source = "backup-history";

export const backupHistorySyncSource: SyncSource = {
  name: source,
  description: "Encrypt and back up Timeline history to R2 with restic",
  enabled: true,
  defaultInterval: "1d",
  protectedFromUpdates: true,
  configSchema: NETWORK_GUARD_CONFIG_FIELDS,

  async canSync(settings) {
    if (!settings) return "Set up the history backup before running it";
    if (!(await loadConfig()).backup.r2?.enabled) return "Enable [backup.r2] on the host";
    return null;
  },

  async sync(options) {
    const started = Date.now();
    const result = { source, eventsAdded: 0, eventsUpdated: 0 };
    try {
      // A scratch sync:once run must never rotate the host's real backups.
      if (options.jobId === undefined) throw new Error("Run History Backup from the Timeline service");
      const path = resolve(getTimelineDbPath());
      if (path !== resolve(getHostDbPath())) throw new Error("History Backup requires the database configured on the host");
      const r2 = (await loadConfig()).backup.r2;
      if (!r2?.enabled || options.config.sources[source]?.enabled !== true) throw new Error("History backup is not configured");
      const db = getAppStateDb();
      const previous = getSyncState<{ repositoryId: string; verifiedAt: number }>(db, source);
      const backup = await backupHistory(path, repositoryEnvironment(r2), previous, {
        signal: options.signal, localWork: options.localWork, guard: options.guard,
        onVerified: repositoryId => setSyncState(db, source, { repositoryId, verifiedAt: Date.now() }),
      });
      if (backup.skip) return { ...backup.skip, durationMs: Date.now() - started };
      const { sizeBytes, verified } = backup;
      return { ...result, success: true, durationMs: Date.now() - started, metadata: { sizeBytes, verified } };
    } catch (err) {
      return { ...result, success: false, durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : "History backup failed" };
    }
  },
};
