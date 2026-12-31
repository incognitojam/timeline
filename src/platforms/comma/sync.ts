import { z } from "zod";
import { getSecret } from "../../config/secrets";
import { getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { getDb } from "../../db/schema";
import { runLocalWork } from "../../jobs/local-work";
import type { SyncSource } from "../../sync/types";
import { CommaError, DAY, importDrives, retryUntil } from "./parser";
import { syncDriveRoutes } from "./routes";

const deviceId = z.string().trim().regex(/^[a-zA-Z0-9]{16}$/).transform(id => /^[a-f0-9]+$/i.test(id) ? id.toLowerCase() : id);
const deviceHelp = "Enter the 16-character comma.ai device ID";
const secret = "COMMA_JWT";
const cooldown = "comma:retry";
const limit = 1000;

function connection(config?: Record<string, unknown>) {
  const device = deviceId.safeParse(config?.dongleId);
  if (!device.success) throw new CommaError(deviceHelp);
  const token = getSecret(secret);
  if (!token || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new CommaError("Set a JWT from useradmin.comma.ai in Sync settings");
  return { device: device.data, token };
}

export const commaSyncSource: SyncSource = {
  name: "comma",
  description: "Import drives from comma.ai. Precise GPS routes are stored privately in Timeline and its backups.",
  enabled: true,
  defaultInterval: "1h",
  configSchema: [{
    key: "dongleId", type: "string", label: "Device ID", required: true,
    description: "The 16-character dongle ID from the device page in comma Connect.",
  }],
  // Reject accidental pastes of the JWT into the ordinary settings store.
  mergeSettingsPatch(patch) {
    const result = z.strictObject({ dongleId: deviceId.nullish() }).safeParse(patch);
    return result.success ? { settings: result.data } : { error: deviceHelp, field: "settings.dongleId" };
  },
  secrets: [{ name: secret, label: "comma.ai token", description: "Sign in at useradmin.comma.ai and choose Get JWT. The token lasts 90 days and grants account access." }],
  async canSync(config) {
    try {
      connection(config);
      return null;
    } catch (error) {
      return error instanceof CommaError ? error.message : "Cannot read comma.ai credentials";
    }
  },
  async sync(options) {
    const now = Date.now();
    const base = { source: "comma", eventsAdded: 0, eventsUpdated: 0 };
    const timeout = AbortSignal.timeout(30_000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    try {
      const { device, token } = connection(options.config.sources.comma);
      const app = getAppStateDb();
      const retryAt = getSyncState<number>(app, cooldown);
      if (retryAt && retryAt > now) {
        return { ...base, success: true, skipped: true, durationMs: 0, metadata: { skipReason: "Waiting for comma.ai rate limit" } };
      }
      async function get(path: string): Promise<unknown> {
        signal.throwIfAborted();
        const response = await fetch("https://api.comma.ai/" + path, {
          headers: { Authorization: "JWT " + token }, redirect: "error", signal,
        }).catch(() => { throw new CommaError("Could not reach comma.ai"); });
        if (response.status === 429) setSyncState(app, cooldown, retryUntil(response));
        if (response.status === 401) throw new CommaError("Replace the comma.ai token in Sync settings");
        if (!response.ok) throw new CommaError("comma.ai HTTP " + response.status);
        return response.json().catch(() => { throw new CommaError("Invalid comma.ai response"); });
      }

      // The route endpoint can return an empty list even for an unknown device.
      const devices = z.array(z.object({ dongle_id: z.string() })).safeParse(await get("v1/me/devices/"));
      if (!devices.success) throw new CommaError("Invalid comma.ai device list");
      if (!devices.data.some(row => row.dongle_id === device)) throw new CommaError("Device not linked to this comma.ai account");

      const from = now - 7 * DAY;
      // Fetch an extra day so drives already underway at the cutoff keep their full duration.
      const data = await get(`v1/devices/${device}/routes_segments?start=${from - DAY}&end=${now}&limit=${limit}`);
      if (Array.isArray(data) && data.length >= limit) throw new CommaError("comma.ai drive list reached the request limit");
      const { eventsAdded, eventsUpdated, incomplete, conflicts, routes } = await runLocalWork(options.localWork, options.signal, () => {
        using db = getDb();
        return importDrives(db, device, data, from, now);
      });
      const gps = await syncDriveRoutes(app, device, routes, signal).catch(() => null);
      if (!gps) {
        return {
          source: "comma", success: false, eventsAdded, eventsUpdated, durationMs: Date.now() - now,
          error: "Drive summaries saved but could not update comma.ai routes",
        };
      }
      const skipped = !eventsAdded && !eventsUpdated && !gps.saved;
      return {
        source: "comma", success: true, eventsAdded, eventsUpdated, durationMs: Date.now() - now,
        skipped, metadata: { requests: 2 + gps.requested, incomplete, conflicts, gps, skipReason: skipped ? "No drive changes" : undefined },
      };
    } catch (error) {
      if (options.signal?.aborted) {
        return { ...base, success: true, skipped: true, durationMs: Date.now() - now, metadata: { skipReason: "Sync cancelled" } };
      }
      if (timeout.aborted) return { ...base, success: false, durationMs: Date.now() - now, error: "comma.ai request timed out" };
      return {
        ...base, success: false, durationMs: Date.now() - now,
        error: error instanceof CommaError ? error.message : "Could not sync comma.ai drives",
      };
    }
  },
};
