/**
 * The `transcribe` job: one attempt at one run (see store.ts for the run's
 * life). Nothing is sent until the audio is ready and known not to be silent.
 * Logs name the run and event ids only.
 */
import type { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMediaStore, type MediaStore } from "../../../media/storage";
import { AudioError, type AudioTools, audioTools, FFMPEG_MISSING, LEVELLING_FILTER, SILENCE_PEAK, wavPeak } from "./audio";
import { balance, type Fetch, ScribeError, type ScribeSettings, transcribe } from "./scribe";
import {
  claimSend,
  finishRun,
  getRun,
  markFailed,
  markInterrupted,
  markUnsent,
  readRecordingEvent,
  reservedCredits,
  runPreparation,
  type RunRow,
  saveResponse,
  SILENT_ERROR,
} from "./store";

export interface TranscribeJobDeps {
  fetch?: Fetch;
  mediaStore?: MediaStore;
}

/** A 4xx other than a timeout means ElevenLabs refused the request rather than transcribing it. */
function refusedBeforeWork(error: unknown): error is ScribeError {
  return error instanceof ScribeError && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 408;
}

/** The AMR original as a local path: the media store's file, or a copy restored into `dir`. */
async function originalPath(db: Database, store: MediaStore, eventId: number, sha256: string, dir: string): Promise<string> {
  const row = db
    .prepare(
      `SELECT storage_path FROM attachments
       WHERE event_id = ? AND status = 'stored' AND mime_type LIKE 'audio/amr%' AND content_hash = ?
       ORDER BY id LIMIT 1`,
    )
    .get(eventId, sha256) as { storage_path: string } | null;
  if (!row) throw new AudioError("The recording's original audio is not stored");
  const local = store.getAbsolutePath(row.storage_path);
  if (existsSync(local)) return local;
  const bytes = await store.readUncached(row.storage_path, sha256);
  if (!bytes) throw new AudioError("The recording's original audio could not be read");
  const restored = join(dir, "original.amr");
  await writeFile(restored, bytes);
  return restored;
}

/**
 * Decodes, checks, levels when the run asks for it, and encodes the audio in
 * `dir`. Silence is judged before levelling, which would lift it. Returns the
 * FLAC's path, or why nothing will be sent. Messages of errors other than
 * AudioError can name the file, so they are replaced.
 */
async function prepareAudio(
  db: Database,
  run: RunRow,
  tools: AudioTools,
  dir: string,
  signal: AbortSignal,
  deps: TranscribeJobDeps,
): Promise<{ flac: string } | { refused: string }> {
  try {
    const amr = await originalPath(db, deps.mediaStore ?? (await getMediaStore()), run.event_id, run.audio_sha256, dir);
    const preparation = runPreparation(run);
    if (preparation.audio === "levelled") {
      if (!tools.level) return { refused: `${FFMPEG_MISSING}; nothing was sent` };
      // Asked for before an update changed the settings: what was confirmed can no longer be made.
      if (preparation.filter !== LEVELLING_FILTER) return { refused: "The levelling settings have changed since this was asked for; nothing was sent" };
    }
    const decoded = join(dir, "audio.wav");
    await tools.toWav(amr, decoded, signal);
    if ((await wavPeak(decoded)) <= SILENCE_PEAK) return { refused: SILENT_ERROR };
    let wav = decoded;
    if (preparation.audio === "levelled" && tools.level) {
      wav = join(dir, "levelled.wav");
      await tools.level(decoded, wav, signal);
    }
    const flac = join(dir, "audio.flac");
    await tools.toFlac(wav, flac, signal);
    return { flac };
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof AudioError) return { refused: `${error.message}; nothing was sent` };
    // The name and code only: messages can quote the file's path.
    const kind = error instanceof Error ? [error.name, (error as NodeJS.ErrnoException).code].filter(Boolean).join(" ") : typeof error;
    console.error(`[transcribe] Preparing run ${run.id} (event ${run.event_id}) failed: ${kind}`);
    return { refused: "The audio could not be prepared; nothing was sent" };
  }
}

/**
 * Why the plan cannot pay for the run now, or null. Asked with the key that
 * will send it, just before sending: the API checked when the run was asked
 * for, but other runs, or another key, may have changed what is left since.
 * The runner runs one job at a time, so no other run is sending meanwhile.
 */
async function unaffordable(db: Database, run: RunRow, signal: AbortSignal, deps: TranscribeJobDeps): Promise<string | null> {
  let plan: Awaited<ReturnType<typeof balance>>;
  try {
    plan = await balance(deps.fetch, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    return `${error instanceof ScribeError ? error.message : "The balance could not be read"}; nothing was sent`;
  }
  const left = plan.remaining - reservedCredits(db, { queued: false, except: run.id });
  return run.credits_estimate > left ? `This needs about ${run.credits_estimate} credits and the plan has ${Math.max(0, left)} left; nothing was sent` : null;
}

/** How long to wait for Scribe: twice the recording's length, and at least 15 minutes. */
function uploadTimeoutMs(durationMs: number): number {
  return Math.max(15 * 60_000, 2 * durationMs);
}

/** Sends the audio and keeps the response. Returns the run's status afterwards. */
async function send(db: Database, run: RunRow, flac: string, signal: AbortSignal, deps: TranscribeJobDeps): Promise<string> {
  const refused = await unaffordable(db, run, signal, deps);
  if (refused) {
    markUnsent(db, run.id, refused);
    return getRun(db, run.id)?.status ?? "missing";
  }
  if (!claimSend(db, run.id)) return getRun(db, run.id)?.status ?? "missing";
  const timeoutMs = uploadTimeoutMs(readRecordingEvent(db, run.event_id)?.durationMs ?? 0);
  console.log(`[transcribe] Sending run ${run.id} (event ${run.event_id})`);
  let response: string;
  try {
    response = await transcribe(flac, JSON.parse(run.settings) as ScribeSettings, signal, timeoutMs, deps.fetch);
  } catch (error) {
    if (refusedBeforeWork(error)) {
      markFailed(db, run.id, `${error.message}; nothing was transcribed`);
      return "failed";
    }
    // Stopped mid-request: the runner requeues the job, and its next attempt marks the run interrupted.
    if (signal.aborted) throw error;
    const reason = error instanceof ScribeError
      ? error.message
      : error instanceof Error && error.name === "TimeoutError"
        ? `ElevenLabs did not answer within ${Math.round(timeoutMs / 60_000)} minutes`
        : "The response did not arrive";
    markInterrupted(db, run.id, `${reason}; ElevenLabs may have charged for it`);
    return "interrupted";
  }
  saveResponse(db, run.id, response);
  finishRun(db, run.id);
  return getRun(db, run.id)?.status ?? "missing";
}

export async function runTranscribeJob(
  db: Database,
  runId: number,
  signal: AbortSignal,
  deps: TranscribeJobDeps = {},
): Promise<{ status: string }> {
  const run = getRun(db, runId);
  if (!run || run.status !== "sending") return { status: run?.status ?? "missing" };
  if (run.response !== null) {
    finishRun(db, runId);
    return { status: getRun(db, runId)?.status ?? "missing" };
  }
  if (run.sent_at !== null) {
    // An earlier attempt of this job was stopped while sending.
    markInterrupted(db, runId, "The service stopped while sending; ElevenLabs may have charged for it");
    return { status: "interrupted" };
  }
  const tools = audioTools();
  if (!tools) {
    markUnsent(db, runId, "Transcription needs the macOS service; nothing was sent");
    return { status: "failed" };
  }

  await mkdir(tmpdir(), { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), "timeline-transcribe-"));
  try {
    const audio = await prepareAudio(db, run, tools, dir, signal, deps);
    if ("refused" in audio) {
      markUnsent(db, runId, audio.refused);
      return { status: "failed" };
    }
    const status = await send(db, run, audio.flac, signal, deps);
    console.log(`[transcribe] Run ${runId} (event ${run.event_id}) is ${status}`);
    return { status };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
