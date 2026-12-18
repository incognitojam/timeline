/**
 * ElevenLabs, as Timeline talks to it. The host is a constant rather than a
 * setting, so no configuration change can send the key or audio elsewhere.
 * The key is read at request time and goes only into the `xi-api-key` header.
 *
 * Errors are fixed text plus the HTTP status and ElevenLabs' own error code:
 * never the response body, which can echo what was sent.
 */
import { getSecret } from "../../../config/secrets";

export const ELEVENLABS_HOST = "https://api.elevenlabs.io";
export const ELEVENLABS_API_KEY = "ELEVENLABS_API_KEY";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class ScribeError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or null when no response arrived. */
    readonly status: number | null,
  ) {
    super(message);
    this.name = "ScribeError";
  }
}

/**
 * ElevenLabs' error codes (`detail.status`) worth naming. Only these are
 * repeated, since anything else in an error body could echo what was sent.
 */
const KNOWN_ERROR_CODES = new Set([
  "invalid_api_key",
  "missing_permissions",
  "insufficient_permissions",
  "quota_exceeded",
  "invalid_request",
  "too_many_concurrent_requests",
  "system_busy",
]);

async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { detail?: { status?: unknown } };
    const code = body?.detail?.status;
    return typeof code === "string" && KNOWN_ERROR_CODES.has(code) ? code : null;
  } catch {
    return null;
  }
}

async function responseError(response: Response, permission: string): Promise<ScribeError> {
  const code = await errorCode(response);
  const suffix = code ? `, ${code}` : "";
  // A restricted key without the permission is refused with 401 too, but the key itself is fine.
  if (code === "missing_permissions" || code === "insufficient_permissions") {
    return new ScribeError(`The ElevenLabs key does not have ${permission} access (HTTP ${response.status}${suffix})`, response.status);
  }
  if (response.status === 401) return new ScribeError(`ElevenLabs refused the API key (HTTP 401${suffix})`, 401);
  return new ScribeError(`ElevenLabs returned an error (HTTP ${response.status}${suffix})`, response.status);
}

export function apiKey(): string {
  const key = getSecret(ELEVENLABS_API_KEY);
  if (!key) throw new ScribeError("No ElevenLabs API key is set", null);
  return key;
}

/**
 * Sends one request to ElevenLabs. A failure to connect becomes a ScribeError
 * with no status. `permission` is the key permission the request needs, as
 * ElevenLabs names it when creating a key.
 */
export async function elevenLabsRequest(path: string, permission: string, init: RequestInit, fetchFn: Fetch = fetch): Promise<Response> {
  const headers = new Headers(init.headers);
  try {
    headers.set("xi-api-key", apiKey());
  } catch (error) {
    if (error instanceof ScribeError) throw error;
    throw new ScribeError("The saved ElevenLabs key cannot be sent; replace it", null);
  }
  let response: Response;
  try {
    // A redirect would carry the key to wherever it points.
    response = await fetchFn(`${ELEVENLABS_HOST}${path}`, { ...init, headers, redirect: "error" });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ScribeError("Could not reach ElevenLabs", null);
  }
  if (!response.ok) throw await responseError(response, permission);
  return response;
}

export interface Balance {
  /** Credits left in this billing period. */
  remaining: number;
  limit: number;
  /** When the period's credits reset, or null when ElevenLabs gives no date. */
  resetsAt: string | null;
}

/** The plan's credits left, from `GET /v1/user/subscription`. */
export async function balance(fetchFn: Fetch = fetch, signal?: AbortSignal): Promise<Balance> {
  const response = await elevenLabsRequest("/v1/user/subscription", "User read", { method: "GET", signal }, fetchFn);
  const body = (await response.json().catch(() => null)) as {
    character_count?: unknown;
    character_limit?: unknown;
    next_character_count_reset_unix?: unknown;
  } | null;
  const used = body?.character_count;
  const limit = body?.character_limit;
  if (typeof used !== "number" || typeof limit !== "number") {
    throw new ScribeError("ElevenLabs sent a subscription without credit counts", response.status);
  }
  const reset = typeof body?.next_character_count_reset_unix === "number" ? new Date(body.next_character_count_reset_unix * 1000) : null;
  return {
    remaining: Math.max(0, limit - used),
    limit,
    resetsAt: reset && !Number.isNaN(reset.getTime()) ? reset.toISOString() : null,
  };
}

/**
 * The Scribe models a run can be made with, the default first; ElevenLabs
 * charges the same for each. Changing the default re-transcribes nothing:
 * each run records its own, and a transcript made with another model is
 * shown as made with older inputs.
 */
export const SCRIBE_MODELS = ["scribe_v3", "scribe_v2"] as const;
export type ScribeModel = (typeof SCRIBE_MODELS)[number];
export const SCRIBE_MODEL: ScribeModel = SCRIBE_MODELS[0];

export function isScribeModel(value: unknown): value is ScribeModel {
  return SCRIBE_MODELS.some((model) => model === value);
}

/** What a run sends besides the audio, stored with the run. */
export interface ScribeSettings {
  model_id: string;
  language_code?: string;
  num_speakers?: number;
  diarize: boolean;
  tag_audio_events: boolean;
  timestamps_granularity: "word";
  /** Spellings confirmed for this transcription. */
  keyterms: string[];
}

export function scribeSettings(keyterms: string[], model: ScribeModel = SCRIBE_MODEL, call = true, speakerLimit: number | null = null): ScribeSettings {
  return {
    model_id: model,
    ...(call ? { language_code: "en" } : {}),
    ...(call && speakerLimit !== null ? { num_speakers: speakerLimit } : {}),
    diarize: true,
    tag_audio_events: false,
    timestamps_granularity: "word",
    keyterms,
  };
}

/**
 * Sends the audio file at `path` to Scribe and returns the response body
 * as received, unparsed, so it can be saved before anything reads it.
 */
export async function transcribe(
  path: string,
  settings: ScribeSettings,
  signal: AbortSignal,
  timeoutMs: number,
  fetchFn: Fetch = fetch,
): Promise<string> {
  const form = new FormData();
  for (const [name, value] of Object.entries(settings)) {
    if (Array.isArray(value)) for (const item of value) form.append(name, item);
    else form.append(name, String(value));
  }
  // A Bun.file part streams from disk. Wrapped, so the upload is named
  // audio.flac rather than after the local path.
  form.append("file", new File([Bun.file(path)], "audio.flac", { type: "audio/flac" }));
  // `timeout: false` lifts Bun's own limit on a quiet response, leaving the explicit one.
  const init = { method: "POST", body: form, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), timeout: false };
  const response = await elevenLabsRequest("/v1/speech-to-text", "Speech to Text", init as RequestInit, fetchFn);
  return response.text();
}
