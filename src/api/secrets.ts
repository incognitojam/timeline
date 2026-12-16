import { Hono } from "hono";
import {
  deleteSecret,
  getSecretStatus,
  isSecretFromEnvironment,
  type SecretStatus,
  setSecret,
  storedSecretOrigin,
} from "../config/secrets";
import { getAppStateDb } from "../db/app-state";
import { getSyncSourceRow, parseSyncSourceSettings } from "../sync/config";
import { SYNC_SOURCES } from "../sync/sources";
import type { SyncSource, SyncSourceSecret } from "../sync/types";
import { BOT_SECRET } from "../platforms/discord/shared/backfill";
import { TRANSCRIPTION_SECRET } from "./transcription";
import { notifySyncConfigChanged } from "./service-control";

/** Secrets a feature reads rather than a sync source: never bound to a URL setting. */
const FEATURE_SECRETS: readonly SyncSourceSecret[] = [TRANSCRIPTION_SECRET, BOT_SECRET];

const DECLARED = new Map<string, { source: SyncSource | null; secret: SyncSourceSecret }>();
function declare(secret: SyncSourceSecret, source: SyncSource | null): void {
  if (DECLARED.has(secret.name)) throw new Error(`Secret ${secret.name} is declared twice`);
  DECLARED.set(secret.name, { source, secret });
}
for (const source of SYNC_SOURCES) {
  for (const secret of source.secrets ?? []) declare(secret, source);
}
for (const secret of FEATURE_SECRETS) declare(secret, null);

/** The origin of the URL setting a secret is bound to: undefined when unbound, null when that setting has none. */
export function boundOrigin(secret: SyncSourceSecret, settings: Record<string, unknown>): string | null | undefined {
  if (secret.boundTo === undefined) return undefined;
  const value = settings[secret.boundTo];
  if (typeof value !== "string") return null;
  try {
    const { origin } = new URL(value);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

function storedSettings(source: SyncSource | null): Record<string, unknown> {
  if (!source) return {};
  const row = getSyncSourceRow(source.name, getAppStateDb());
  return row ? parseSyncSourceSettings(row) : {};
}

export interface SourceSecretInfo extends SyncSourceSecret, SecretStatus {
  /** False while the setting it is bound to has no URL to bind to. */
  canSet: boolean;
}

export function sourceSecrets(source: SyncSource, settings: Record<string, unknown>): SourceSecretInfo[] {
  return (source.secrets ?? []).map((secret) => {
    const origin = boundOrigin(secret, settings);
    return {
      ...secret,
      ...getSecretStatus(secret.name, { origin: origin ?? undefined }),
      canSet: origin !== null,
    };
  });
}

/** Forgets stored secrets whose bound URL setting now points at another origin. */
export function forgetRebasedSecrets(source: SyncSource, settings: Record<string, unknown>): void {
  for (const secret of source.secrets ?? []) {
    const stored = storedSecretOrigin(secret.name);
    if (stored === undefined || secret.boundTo === undefined) continue;
    if (stored !== boundOrigin(secret, settings)) deleteSecret(secret.name);
  }
}

function isHeaderValue(value: string): boolean {
  try {
    new Headers({ "x-secret": value });
    return true;
  } catch {
    return false;
  }
}

export function createSecretRoutes() {
  return new Hono()
    .put("/api/secrets/:name", async (c) => {
      const entry = DECLARED.get(c.req.param("name"));
      if (!entry) return c.json({ error: "Unknown secret" }, 404);
      if (isSecretFromEnvironment(entry.secret.name)) {
        return c.json({ error: `${entry.secret.name} is set in the environment file; remove it there to set it here` }, 409);
      }
      const body = await c.req.json().catch(() => null) as { value?: unknown; origin?: unknown } | null;
      const value = typeof body?.value === "string" ? body.value.trim() : "";
      // Secrets go into request headers, which can't carry control characters.
      if (value === "" || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value) || !isHeaderValue(value)) {
        return c.json({ error: "value must be one line of plain text, at most 4096 characters", field: "value" }, 400);
      }

      const settings = storedSettings(entry.source);
      const origin = boundOrigin(entry.secret, settings);
      const setting = entry.source?.configSchema?.find((field) => field.key === entry.secret.boundTo)?.label ?? entry.secret.boundTo;
      if (origin === null) {
        return c.json({ error: `Save the ${setting} first`, field: "value" }, 400);
      }
      // The server the person entering it was shown, which another tab may since have changed.
      if (origin !== undefined && body?.origin !== origin) {
        return c.json({ error: `The saved ${setting} has changed; reload and check it before entering the ${entry.secret.label.toLowerCase()}`, field: "value" }, 409);
      }
      setSecret(entry.secret.name, value, { origin });
      notifySyncConfigChanged();
      return c.json(getSecretStatus(entry.secret.name, { origin }));
    })

    .delete("/api/secrets/:name", (c) => {
      const entry = DECLARED.get(c.req.param("name"));
      if (!entry) return c.json({ error: "Unknown secret" }, 404);
      if (isSecretFromEnvironment(entry.secret.name)) {
        return c.json({ error: `${entry.secret.name} is set in the environment file; remove it there` }, 409);
      }
      deleteSecret(entry.secret.name);
      notifySyncConfigChanged();
      const origin = boundOrigin(entry.secret, storedSettings(entry.source));
      return c.json(getSecretStatus(entry.secret.name, { origin: origin ?? undefined }));
    });
}
