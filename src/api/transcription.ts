import { Hono } from "hono";
import { getSecretStatus, type SecretStatus } from "../config/secrets";
import { balance, type Balance, ELEVENLABS_API_KEY, ScribeError } from "../platforms/call-recordings/transcribe/scribe";
import type { SyncSourceSecret } from "../sync/types";

export const TRANSCRIPTION_SECRET: SyncSourceSecret = {
  name: ELEVENLABS_API_KEY,
  label: "Key",
  description: "Your ElevenLabs API key, sent only to api.elevenlabs.io.",
};

const BALANCE_TIMEOUT_MS = 10_000;

export interface TranscriptionStatus {
  key: SyncSourceSecret & SecretStatus;
  /** Null when no key is set or ElevenLabs could not say. */
  balance: Balance | null;
  balanceError: string | null;
}

export function createTranscriptionRoutes() {
  return new Hono().get("/api/transcription/status", async (c) => {
    const key = { ...TRANSCRIPTION_SECRET, ...getSecretStatus(ELEVENLABS_API_KEY) };
    const status: TranscriptionStatus = { key, balance: null, balanceError: null };
    if (key.source === null) return c.json(status);
    try {
      status.balance = await balance(fetch, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(BALANCE_TIMEOUT_MS)]));
    } catch (error) {
      if (error instanceof ScribeError) {
        status.balanceError = error.message;
      } else if (error instanceof Error && error.name === "TimeoutError") {
        status.balanceError = "ElevenLabs did not answer in time";
      } else {
        throw error;
      }
    }
    return c.json(status);
  });
}
