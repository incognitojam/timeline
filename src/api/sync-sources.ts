import { Hono } from "hono";
import { isValidTimeoutDelay, MAX_TIMEOUT_DELAY_MS, parseInterval } from "../config";
import { preparePackagedSyncSettings } from "../config/packaged-paths";
import { getAppStateDb } from "../db/app-state";
import { getPackagedResourceRoot } from "../runtime-paths";
import { SYNC_SOURCES } from "../sync/sources";
import type { SyncSource } from "../sync/types";
import {
  getDefaultSyncInterval,
  getSyncSourceRow,
  parseSyncSourceSettings,
  type SyncSourceRow,
  upsertSyncSourcePatch,
  validateSettingsPatch,
} from "../sync/config";
import { isPlainJsonObject } from "../shared/guards";
import { forgetRebasedSecrets, sourceSecrets } from "./secrets";
import { notifySyncConfigChanged } from "./service-control";

function isEffectivelyEnabled(
  registered: { enabled: boolean },
  row: Pick<SyncSourceRow, "enabled"> | undefined | null
): boolean {
  return registered.enabled && row !== undefined && row !== null && row.enabled !== 0;
}

/**
 * The source's credential status. A store that can't be read (a damaged
 * secrets.json, say) is logged and reported as missing credentials for this
 * source, rather than failing the whole list; its syncs report the error.
 */
function credentialStatus(registered: SyncSource, settings: Record<string, unknown>) {
  try {
    return {
      secrets: sourceSecrets(registered, settings),
      ...(registered.connection ? { connection: registered.connection() } : {}),
      ...(registered.authStatus ? { authStatus: registered.authStatus() } : {}),
    };
  } catch (error) {
    console.warn(`[sync-sources] ${registered.name}: ${error instanceof Error ? error.message : String(error)}`);
    return {
      secrets: (registered.secrets ?? []).map((secret) => ({ ...secret, source: null, updatedAt: null, origin: null, canSet: false })),
      ...(registered.authStatus ? { authStatus: "needs-reauth" as const } : {}),
    };
  }
}

function serializeSource(source: string, schedulerDefaultInterval: string) {
  const appDb = getAppStateDb();
  const registered = SYNC_SOURCES.find((candidate) => candidate.name === source);
  if (!registered) return null;

  const row = getSyncSourceRow(source, appDb);
  const settings = row ? parseSyncSourceSettings(row) : {};
  const enabled = isEffectivelyEnabled(registered, row);
  const defaultInterval = getDefaultSyncInterval(registered, { ...settings, enabled }, appDb) ?? schedulerDefaultInterval;
  const effectiveInterval = row?.interval ?? defaultInterval;
  return {
    name: registered.name,
    description: registered.description,
    configured: row !== null,
    enabled,
    interval: row?.interval ?? null,
    effectiveInterval,
    effectiveIntervalMs: parseInterval(effectiveInterval),
    defaultInterval,
    settings,
    settingsSchema: registered.configSchema ?? [],
    ...credentialStatus(registered, settings),
  };
}

export function createSyncSourceRoutes(schedulerDefaultInterval: string) {
  return new Hono()
    .get("/api/sync/sources", (c) => {
      const sources = SYNC_SOURCES.map((source) => serializeSource(source.name, schedulerDefaultInterval));
      return c.json({ sources });
    })

    .patch("/api/sync/sources/:source", async (c) => {
      const source = c.req.param("source");
      if (!SYNC_SOURCES.some((candidate) => candidate.name === source)) {
        return c.json({ error: `Unknown sync source: ${source}` }, 404);
      }

      const body = await c.req.json().catch(() => null);
      if (!isPlainJsonObject(body)) {
        return c.json({ error: "Expected JSON object body" }, 400);
      }

      const bodyRecord = body as Record<string, unknown>;
      const keys = Object.keys(bodyRecord);
      if (keys.length === 0) {
        return c.json({ error: "PATCH /api/sync/sources/:source accepts enabled, interval, and/or settings" }, 400);
      }
      if (keys.some((key) => key !== "enabled" && key !== "interval" && key !== "settings")) {
        return c.json({ error: "PATCH /api/sync/sources/:source only accepts enabled, interval, and settings" }, 400);
      }

      const patch: {
        enabled?: boolean;
        interval?: string | null;
        settings?: Record<string, unknown | null>;
      } = {};

      if ("enabled" in bodyRecord) {
        if (typeof bodyRecord.enabled !== "boolean") {
          return c.json({ error: "enabled must be a boolean", field: "enabled" }, 400);
        }
        patch.enabled = bodyRecord.enabled;
      }

      if ("interval" in bodyRecord) {
        if (bodyRecord.interval !== null && typeof bodyRecord.interval !== "string") {
          return c.json(
            { error: "interval must be a duration string or null", field: "interval" },
            400
          );
        }
        if (typeof bodyRecord.interval === "string") {
          try {
            const intervalMs = parseInterval(bodyRecord.interval);
            if (intervalMs <= 0 || !isValidTimeoutDelay(intervalMs)) {
              return c.json(
                {
                  error:
                    `interval must be greater than 0ms and no more than ${MAX_TIMEOUT_DELAY_MS}ms`,
                  field: "interval",
                },
                400
              );
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return c.json({ error: message, field: "interval" }, 400);
          }
        }
        patch.interval = bodyRecord.interval;
      }

      const registered = SYNC_SOURCES.find((candidate) => candidate.name === source);
      if ("settings" in bodyRecord && registered?.mergeSettingsPatch) {
        const row = getSyncSourceRow(source, getAppStateDb());
        const merged = registered.mergeSettingsPatch(bodyRecord.settings, row ? parseSyncSourceSettings(row) : {});
        if ("error" in merged) return c.json(merged, 400);
        patch.settings = merged.settings;
      } else if ("settings" in bodyRecord) {
        if (!registered?.configSchema) {
          return c.json(
            { error: "settings are not editable for this source", field: "settings" },
            400
          );
        }
        const validated = validateSettingsPatch(bodyRecord.settings, registered.configSchema);
        if ("error" in validated) return c.json(validated, 400);
        if (getPackagedResourceRoot()) {
          try {
            preparePackagedSyncSettings(
              source,
              validated.settings,
              registered.configSchema,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return c.json({ error: message, field: "settings" }, 400);
          }
        }
        patch.settings = validated.settings;
      }

      const updated = upsertSyncSourcePatch(source, patch, getAppStateDb());
      if (registered && patch.settings) forgetRebasedSecrets(registered, parseSyncSourceSettings(updated));
      notifySyncConfigChanged();

      const serialized = serializeSource(source, schedulerDefaultInterval);
      if (!serialized) {
        return c.json({ error: `Unknown sync source: ${source}` }, 404);
      }
      return c.json(serialized);
    });
}
