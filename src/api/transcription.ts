import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { getSecretStatus, type SecretStatus } from "../config/secrets";
import { enqueueJob } from "../jobs/store";
import { EVENT_SOURCE } from "../platforms/call-recordings/parser";
import { audioTools } from "../platforms/call-recordings/transcribe/audio";
import type { Turn } from "../platforms/call-recordings/transcribe/render";
import { balance, type Balance, ELEVENLABS_API_KEY, SCRIBE_MODEL, ScribeError, scribeSettings } from "../platforms/call-recordings/transcribe/scribe";
import {
  currentRun,
  dedupeKey,
  discardUnsentRun,
  estimateCredits,
  JOB_KIND,
  keytermsFor,
  MIN_DURATION_MS,
  possiblyCharged,
  type Recording,
  readRecordingEvent,
  reservedCredits,
  RunChanged,
  type RunRow,
  runTurns,
  SILENT_ERROR,
  settleOrphan,
  settleOrphans,
  startRun,
} from "../platforms/call-recordings/transcribe/store";
import type { SyncSourceSecret } from "../sync/types";
import { isJobRunnerRunning } from "./status";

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

/** The balance, or why ElevenLabs could not give it. */
async function readBalance(signal: AbortSignal): Promise<Balance | string> {
  try {
    return await balance(fetch, AbortSignal.any([signal, AbortSignal.timeout(BALANCE_TIMEOUT_MS)]));
  } catch (error) {
    if (error instanceof ScribeError) return error.message;
    if (error instanceof Error && error.name === "TimeoutError") return "ElevenLabs did not answer in time";
    throw error;
  }
}

export interface TranscriptRunView {
  status: RunRow["status"];
  engine: string;
  requestedAt: string;
  finishedAt: string | null;
  creditsEstimate: number;
  error: string | null;
  /** Whether asking again could help: false once done, and for a silent recording or an unreadable response. */
  canRetry: boolean;
  turns: Turn[] | null;
}

export interface RecordingTranscript {
  /** Why it cannot be transcribed now, or null when it can. */
  unavailable: string | null;
  /**
   * `quote` stands for everything the confirmation agrees to: the credits,
   * what goes with the audio, and the run it follows. The request carries it
   * back, and a changed quote is refused.
   */
  estimate: { credits: number; withKeyterms: boolean; quote: string };
  /** An earlier attempt stopped while sending, so ElevenLabs may already have charged for it. */
  possiblyCharged: boolean;
  run: TranscriptRunView | null;
}

function canRetry(run: RunRow): boolean {
  if (run.status === "interrupted") return true;
  return run.status === "failed" && run.response === null && run.error !== SILENT_ERROR;
}

function runView(run: RunRow, recording: Recording): TranscriptRunView {
  return {
    status: run.status,
    engine: run.engine,
    requestedAt: run.requested_at,
    finishedAt: run.finished_at,
    creditsEstimate: run.credits_estimate,
    error: run.error,
    canRetry: canRetry(run),
    turns: run.status === "done" ? runTurns(run, recording) : null,
  };
}

function unavailableReason(recording: Recording, run: RunRow | null): string | null {
  if (!audioTools()) return "Transcription needs the macOS service";
  if (!isJobRunnerRunning()) return "Transcription needs the service's job runner, which runs with the scheduler or the inbox watcher";
  if (!recording.audioSha256) return "The original audio is not stored";
  if (recording.durationMs < MIN_DURATION_MS) return "Too short to transcribe";
  if (recording.hasContent && run?.status !== "done") return "This recording already has text";
  if (getSecretStatus(ELEVENLABS_API_KEY).source === null) return "Set an ElevenLabs key in Settings to transcribe";
  return null;
}

/** Signs quotes; a restart only makes an open confirmation ask again. */
const QUOTE_SECRET = randomBytes(32);

function quote(recording: Recording, credits: number, keyterms: readonly string[], run: RunRow | null, charged: boolean): string {
  const terms = JSON.stringify([recording.eventId, credits, keyterms, SCRIBE_MODEL, run?.id ?? null, charged]);
  return createHmac("sha256", QUOTE_SECRET).update(terms).digest("base64url");
}

function readTranscript(db: Database, recording: Recording) {
  const found = currentRun(db, recording.eventId);
  const run = found ? settleOrphan(db, found) : null;
  const keyterms = keytermsFor(db, recording);
  const credits = estimateCredits(recording.durationMs, keyterms);
  const charged = possiblyCharged(db, recording.eventId);
  const transcript: RecordingTranscript = {
    unavailable: unavailableReason(recording, run),
    estimate: { credits, withKeyterms: keyterms.length > 0, quote: quote(recording, credits, keyterms, run, charged) },
    possiblyCharged: charged,
    run: run ? runView(run, recording) : null,
  };
  return { transcript, run, keyterms };
}

/** Why a request to transcribe is refused before asking ElevenLabs anything, or null. */
function refusal(
  current: ReturnType<typeof readTranscript>,
  body: { quote?: unknown; acceptPossibleCharge?: unknown } | null,
): string | null {
  const { run, transcript } = current;
  if (run?.status === "done") return "This recording is already transcribed";
  if (run?.status === "sending") return "This recording is already being transcribed";
  if (run && !canRetry(run)) return "Trying again would not help this recording";
  if (transcript.unavailable) return transcript.unavailable;
  if (body?.quote !== transcript.estimate.quote) return "What would be sent or charged has changed; check it and confirm again";
  if (transcript.possiblyCharged && body?.acceptPossibleCharge !== true) {
    return "An earlier attempt may have been charged; confirm that you want to pay again";
  }
  return null;
}

function recordingFor(db: Database, id: string): Recording | null {
  return /^\d{1,15}$/.test(id) ? readRecordingEvent(db, Number(id)) : null;
}

export function createTranscriptionRoutes(db: Database) {
  return new Hono()
    .get("/api/transcription/status", async (c) => {
      const key = { ...TRANSCRIPTION_SECRET, ...getSecretStatus(ELEVENLABS_API_KEY) };
      const status: TranscriptionStatus = { key, balance: null, balanceError: null };
      if (key.source === null) return c.json(status);
      const result = await readBalance(c.req.raw.signal);
      if (typeof result === "string") status.balanceError = result;
      else status.balance = result;
      return c.json(status);
    })

    .get("/api/call-recordings/:id/transcript", (c) => {
      const recording = recordingFor(db, c.req.param("id"));
      if (!recording) return c.json({ error: "Recording not found" }, 404);
      return c.json(readTranscript(db, recording).transcript);
    })

    .post("/api/call-recordings/:id/transcribe", async (c) => {
      const recording = recordingFor(db, c.req.param("id"));
      if (!recording) return c.json({ error: "Recording not found" }, 404);
      const body = await c.req.json().catch(() => null) as { quote?: unknown; acceptPossibleCharge?: unknown } | null;
      const current = readTranscript(db, recording);
      const refused = refusal(current, body);
      if (refused) return c.json({ error: refused }, 409);

      const credits = current.transcript.estimate.credits;
      const plan = await readBalance(c.req.raw.signal);
      if (typeof plan === "string") return c.json({ error: plan }, 502);
      settleOrphans(db);
      const left = plan.remaining - reservedCredits(db, { queued: true });
      if (credits > left) return c.json({ error: `This needs about ${credits} credits and the plan has ${Math.max(0, left)} left` }, 409);

      const audioSha256 = recording.audioSha256;
      if (!audioSha256) return c.json({ error: "The original audio is not stored" }, 409);
      let runId: number;
      try {
        // Refused if another run started while the balance was read.
        runId = startRun(db, recording, audioSha256, scribeSettings(current.keyterms), credits, current.run?.id ?? null);
      } catch (error) {
        if (error instanceof RunChanged) return c.json({ error: error.message }, 409);
        throw error;
      }
      let queued: { deduped: boolean };
      try {
        queued = enqueueJob({ kind: JOB_KIND, source: EVENT_SOURCE, payload: { runId }, dedupeKey: dedupeKey(recording.eventId), maxAttempts: 1, trigger: "manual" });
      } catch (error) {
        discardUnsentRun(db, runId);
        throw error;
      }
      // A job for an earlier run still queued would carry that run, not this one.
      if (queued.deduped) {
        discardUnsentRun(db, runId);
        return c.json({ error: "An earlier attempt is still queued; try again in a moment" }, 409);
      }
      return c.json(readTranscript(db, recording).transcript, 202);
    });
}
