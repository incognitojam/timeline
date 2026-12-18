import { vocabularyRoutes } from "./vocabulary";
import { validKeyterms } from "../shared/keyterms";
import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getSecretStatus, type SecretStatus } from "../config/secrets";
import { getAbsolutePath } from "../media/storage";
import { suggestLevelling } from "../platforms/call-recordings/transcribe/levels";
import { enqueueJob } from "../jobs/store";
import { MAX_SCRIBE_SPEAKERS } from "../platforms/call-recordings/shared/recording";
import { EVENT_SOURCE } from "../platforms/call-recordings/parser";
import { audioTools, FFMPEG_MISSING, LEVELLING_FILTER, preparationFor } from "../platforms/call-recordings/transcribe/audio";
import { carriedNames, compareTranscripts, type Stretch } from "../platforms/call-recordings/transcribe/compare";
import type { Turn } from "../platforms/call-recordings/transcribe/render";
import { wallClock } from "../shared/recordings";
import {
  balance,
  type Balance,
  ELEVENLABS_API_KEY,
  isScribeModel,
  SCRIBE_MODEL,
  SCRIBE_MODELS,
  ScribeError,
  type ScribeModel,
  scribeSettings,
} from "../platforms/call-recordings/transcribe/scribe";
import {
  ChoiceRefused,
  comparisonWords,
  ensureGoogleRun,
  GOOGLE_ENGINE,
  type Confirmed,
  chooseRun,
  currentRun,
  dedupeKey,
  discardUnsentRun,
  estimateCredits,
  JOB_KIND,
  keytermsFor,
  getRun,
  latestRunId,
  MIN_DURATION_MS,
  isStorableName,
  NamingRefused,
  newVersionRun,
  olderInputs,
  originalStoragePath,
  partiesFor,
  possiblyCharged,
  previousRun,
  savedRuns,
  type Recording,
  readRecordingEvent,
  reservedCredits,
  RunChanged,
  runKeyterms,
  runPreparation,
  type RunRow,
  runTurns,
  speakerNames,
  speakerLimit,
  speakerRevision,
  turnSpeakers,
  SILENT_ERROR,
  holdsRunText,
  TEXT_CHANGED,
  settleOrphans,
  editTranscript,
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
const EDIT_MAX_BYTES = 32 * 1024;
/** A request to choose a version: two run ids and perhaps a few names. */
const CHOICE_MAX_BYTES = 32 * 1024;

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
  id: number;
  status: RunRow["status"];
  engine: string;
  /** How the audio was prepared before it was sent. */
  preparation: "original" | "levelled";
  /** Null for automatic detection. Only call recordings offer a limit. */
  speakerLimit?: number | null;
  requestedAt: string;
  finishedAt: string | null;
  creditsEstimate: number;
  error: string | null;
  /** Whether asking again could help: false once done, and for a silent recording or an unreadable response. */
  canRetry: boolean;
  /** How many words the transcript has, once done. */
  words: number | null;
  /** What a new run would make differently: the default model has changed, or the levelling settings have; null when nothing has. */
  olderInputs: "model" | "levelling" | null;
  /** Null for a version other than the current one, which the card shows only by comparing. */
  turns: Turn[] | null;
  revision?: string;
  /** Saved word replacement batches available to undo on this version. */
  correctionCount?: number;
  /** Each of the transcript's speakers, in the order they first speak, once done. */
  speakers: SpeakerView[] | null;
}

export interface SpeakerView {
  /** A detected or locally added speaker. */
  id: string;
  /** "Speaker N", whatever the name. */
  label: string;
  name: string | null;
  turnCount: number;
  /** The speaker's first few lines, shortened, to tell who it is without reading the whole call. */
  samples: string[];
}

const SAMPLE_LINES = 3;
const SAMPLE_LENGTH = 140;

function speakerViews(run: RunRow, turns: Turn[]): SpeakerView[] {
  const names = speakerNames(run);
  const speakers = new Map<string, SpeakerView>();
  for (const turn of turns) {
    if (turn.speakerId === null) continue;
    let speaker = speakers.get(turn.speakerId);
    if (!speaker) {
      speaker = { id: turn.speakerId, label: turn.label, name: Object.hasOwn(names, turn.speakerId) ? names[turn.speakerId] as string : null, turnCount: 0, samples: [] };
      speakers.set(turn.speakerId, speaker);
    }
    speaker.turnCount++;
    if (speaker.samples.length < SAMPLE_LINES) {
      speaker.samples.push(turn.text.length > SAMPLE_LENGTH ? `${turn.text.slice(0, SAMPLE_LENGTH - 1).trimEnd()}…` : turn.text);
    }
  }
  // Keep names for detected speakers even when all their turns moved. Restoring
  // a turn brings back its name, and subsequent edits can still target them.
  turnSpeakers(run)?.detected.forEach((id, index) => {
    if (!speakers.has(id)) speakers.set(id, { id, label: `Speaker ${index + 1}`, name: Object.hasOwn(names, id) ? names[id] as string : null, turnCount: 0, samples: [] });
  });
  return [...speakers.values()];
}

export interface RecordingTranscript {
  timeZone: string;
  /** Why it cannot be transcribed now, or null when it can. */
  unavailable: string | null;
  /** Why the audio cannot be levelled first, or null when it can. */
  levellingUnavailable: string | null;
  /** The engines a run can be made with, as runs record them, the default first. */
  engines: string[];
  /**
   * `quote` stands for everything the confirmation agrees to: the credits,
   * what goes with the audio, and the run it follows. The request carries it
   * back, and a changed quote is refused.
   */
  estimate: { credits: number; keyterms: string[]; quote: string };
  /** Spellings from corrections on earlier calls with the same contact. */
  correctedTerms?: string[];
  /** An earlier attempt stopped while sending, so ElevenLabs may already have charged for it. */
  possiblyCharged: boolean;
  run: TranscriptRunView | null;
  /**
   * A version asked for beside the current transcript since the owner last
   * chose one: being made, failed, or done and waiting to be compared.
   */
  newVersion: TranscriptRunView | null;
  /** The done version the current one replaced, to compare with and choose again, or null. */
  previous: TranscriptRunView | null;
  saved?: TranscriptRunView[];
  /**
   * Whom a speaker can be named as, once there is a transcript to name: the
   * owner's name (null when their contact has none, so no pronoun is ever
   * stored as a name) and the other people Timeline knows on the call.
   */
  parties: { self: string | null; others: string[]; allOthers: boolean } | null;
}

export interface TranscriptComparison {
  current: TranscriptRunView & { speakerCount: number };
  other: TranscriptRunView & { speakerCount: number };
  /** Where they differ most, in time order, with the wall-clock times as `HH:MM:SS`. */
  stretches: (Stretch & { from: string; to: string })[];
  /**
   * Names the other version's speakers would take from the current one's, by
   * who was talking at the same time; empty when it is named already, or
   * nothing matches well enough. They are stored only when sent back with
   * the choice.
   */
  carriedNames: { speakerId: string; label: string; name: string }[];
  /** The current version's names the suggestions came from, sent back with them so a change since is caught. */
  currentNames: Record<string, string>;
}

function canRetry(run: RunRow): boolean {
  if (run.status === "interrupted") return true;
  return run.status === "failed" && run.response === null && run.error !== SILENT_ERROR;
}

function wordCount(run: RunRow, recording: Recording): number | null {
  if (run.status !== "done" || run.response === null) return null;
  return comparisonWords(run, recording).filter((word) => word.isWord).length;
}

function runView(run: RunRow, recording: Recording, full = true): TranscriptRunView {
  const turns = full && run.status === "done" ? runTurns(run, recording) : null;
  return {
    id: run.id,
    status: run.status,
    engine: run.engine,
    preparation: runPreparation(run).audio,
    ...(recording.source === EVENT_SOURCE ? { speakerLimit: speakerLimit(run) } : {}),
    requestedAt: run.requested_at,
    finishedAt: run.finished_at,
    creditsEstimate: run.credits_estimate,
    error: run.error,
    canRetry: canRetry(run),
    words: wordCount(run, recording),
    olderInputs: olderInputs(run),
    turns,
    revision: turns && recording.source === EVENT_SOURCE ? speakerRevision(run, turns) : undefined,
    correctionCount: turns ? turnSpeakers(run)?.batches?.length : undefined,
    speakers: turns ? speakerViews(run, turns) : null,
  };
}

function unavailableReason(db: Database, recording: Recording, run: RunRow | null, newVersion: RunRow | null): string | null {
  if (!audioTools()) return "Transcription needs the macOS service";
  if (!isJobRunnerRunning()) return "Transcription needs the service's job runner, which runs with the scheduler or the inbox watcher";
  if (!recording.audioSha256) return "The original audio is not stored";
  if (recording.durationMs < MIN_DURATION_MS) return "Too short to transcribe";
  if (recording.hasContent && run?.status !== "done") return "This recording already has text";
  // A version could never be chosen, so it would be paid for and thrown away. Skipped while
  // one is pending, when none can be asked for anyway, to keep the card's polling cheap.
  const pending = newVersion?.status === "sending" || newVersion?.status === "done";
  if (run?.status === "done" && !pending && !holdsRunText(db, run, recording)) return TEXT_CHANGED;
  if (getSecretStatus(ELEVENLABS_API_KEY).source === null) return "Set an ElevenLabs key in Settings to transcribe";
  return null;
}

/**
 * The parties a speaker can be named as: only names a save accepts, and the
 * owner once. `allOthers` says whether every other person Timeline knows on
 * the call is offered; suggestions rely on it, so a hidden name never
 * makes the one left look like the only counterparty.
 */
function namingChoices(parties: ReturnType<typeof partiesFor>): RecordingTranscript["parties"] {
  const self = parties.self !== null && isStorableName(parties.self) ? parties.self : null;
  const others = parties.others.filter((name) => name !== parties.self);
  const offered = others.filter(isStorableName);
  return { self, others: offered, allOthers: !parties.hidden && offered.length === others.length };
}

/** Signs quotes; a restart only makes an open confirmation ask again. */
const QUOTE_SECRET = randomBytes(32);

function quote(recording: Recording, credits: number, keyterms: readonly string[], defaults: string[], suggestions: string[], run: RunRow | null, latest: number | null, charged: boolean): string {
  const terms = JSON.stringify([recording.eventId, recording.audioSha256, credits, keyterms, defaults, suggestions, SCRIBE_MODELS, LEVELLING_FILTER, run?.id ?? null, run?.status ?? null, latest, charged]);
  return createHmac("sha256", QUOTE_SECRET).update(terms).digest("base64url");
}

function readTranscript(db: Database, recording: Recording, selected?: string[]) {
  // Every run of the recording, so a charge that may have happened is in the quote.
  ensureGoogleRun(db, recording);
  settleOrphans(db, recording.eventId);
  const run = currentRun(db, recording.eventId);
  const newVersion = run ? newVersionRun(db, run) : null;
  const pixel = recording.source !== EVENT_SOURCE;
  const previous = !pixel && run?.status === "done" ? previousRun(db, run) : null;
  const saved = pixel ? savedRuns(db, recording.eventId) : undefined;
  const parties = partiesFor(db, recording);
  const { suggestions, correctedTerms } = keytermsFor(db, recording, parties, run);
  const defaults = runKeyterms(db, newVersion && canRetry(newVersion) ? newVersion : run, suggestions);
  const keyterms = selected ?? defaults;
  const credits = estimateCredits(recording.durationMs, keyterms);
  const charged = possiblyCharged(db, recording.eventId);
  const latest = latestRunId(db, recording.eventId);
  const transcript: RecordingTranscript = {
    correctedTerms,
    timeZone: recording.timeZone,
    unavailable: unavailableReason(db, recording, run, newVersion),
    levellingUnavailable: audioTools()?.level ? null : FFMPEG_MISSING,
    engines: SCRIBE_MODELS.map((model) => `elevenlabs/${model}`),
    estimate: { credits, keyterms, quote: quote(recording, credits, keyterms, defaults, suggestions, run, latest, charged) },
    possiblyCharged: charged,
    run: run ? runView(run, recording) : null,
    newVersion: newVersion ? runView(newVersion, recording, false) : null,
    previous: previous ? runView(previous, recording, false) : null,
    saved: saved?.map(other => runView(other, recording, false)),
    parties: run?.status !== "done" || run.engine === GOOGLE_ENGINE ? null
      : pixel ? { self: null, others: [], allOthers: false } : namingChoices(parties),
  };
  return { transcript, run, newVersion, latest, keyterms };
}

/** Why a request to transcribe is refused before asking ElevenLabs anything, or null. */
function refusal(
  current: ReturnType<typeof readTranscript>,
  body: { quote?: unknown; acceptPossibleCharge?: unknown } | null,
): string | null {
  const { run, newVersion, transcript } = current;
  if (run?.status === "sending" || newVersion?.status === "sending") return "This recording is already being transcribed";
  if (run && run.status !== "done" && !canRetry(run)) return "Trying again would not help this recording";
  if (transcript.unavailable) return transcript.unavailable;
  if (body?.quote !== transcript.estimate.quote) return "What would be sent or charged has changed; check it and confirm again";
  if (transcript.possiblyCharged && body?.acceptPossibleCharge !== true) {
    return "An earlier attempt may have been charged; confirm that you want to pay again";
  }
  return null;
}

/** What the person confirmed: the recording as `current` read it, and whether they accepted a possible charge. */
function confirmation(current: ReturnType<typeof readTranscript>, body: { acceptPossibleCharge?: unknown } | null): Confirmed {
  return {
    runId: current.run?.id ?? null,
    runStatus: current.run?.status ?? null,
    latestId: current.latest,
    acceptedCharge: body?.acceptPossibleCharge === true,
  };
}

/** Pages loaded before these choices were offered omit them. */
function runChoices(
  body: { preparation?: unknown; engine?: unknown; speakerLimit?: unknown } | null,
  call: boolean,
): { audio: "original" | "levelled"; model: ScribeModel; limit: number | null } | string {
  const audio = body?.preparation === undefined ? "original" : body.preparation;
  if (audio !== "original" && audio !== "levelled") return "Unknown audio preparation";
  const engine = body?.engine === undefined ? `elevenlabs/${SCRIBE_MODEL}` : body.engine;
  const model = typeof engine === "string" && engine.startsWith("elevenlabs/") ? engine.slice("elevenlabs/".length) : null;
  if (!isScribeModel(model)) return "Unknown model";
  const limit = body?.speakerLimit ?? null;
  if (limit !== null) {
    if (!call) return "Only calls accept a speaker limit";
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_SCRIBE_SPEAKERS) {
      return `Speaker limit must be a whole number from 1 to ${MAX_SCRIBE_SPEAKERS}`;
    }
  }
  return { audio, model, limit };
}

function recordingFor(db: Database, id: string): Recording | null {
  return /^\d{1,15}$/.test(id) ? readRecordingEvent(db, Number(id)) : null;
}

export function createTranscriptionRoutes(db: Database) {
  return new Hono()
    .route("/api/transcription/vocabulary", vocabularyRoutes(db))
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
      c.header("Cache-Control", "private, no-store");
      return c.json(readTranscript(db, recording).transcript);
    })

    // Only check the local copy. A hint should never trigger a remote restore.
    .get("/api/call-recordings/:id/levelling", async (c) => {
      const recording = recordingFor(db, c.req.param("id"));
      if (!recording) return c.json({ error: "Recording not found" }, 404);
      const tools = audioTools();
      if (!tools?.level || !tools.ffmpegPath || !recording.audioSha256 || recording.hasContent || currentRun(db, recording.eventId)) {
        return c.json(false);
      }
      const path = originalStoragePath(db, recording.eventId, recording.audioSha256);
      if (!path) return c.json(false);
      try {
        return c.json(await suggestLevelling(tools.ffmpegPath, await getAbsolutePath(path), c.req.raw.signal));
      } catch {
        // Missing media, converter errors and cancellation all mean no suggestion.
        return c.json(false);
      }
    })

    // Re-render the event's text locally from the saved response and its edits.
    .patch(
      "/api/call-recordings/:id/transcript",
      bodyLimit({ maxSize: EDIT_MAX_BYTES, onError: (c) => c.json({ error: "Transcript edit too large" }, 413) }),
      async (c) => {
        const recording = recordingFor(db, c.req.param("id"));
        if (!recording) return c.json({ error: "Recording not found" }, 404);
        const body = await c.req.json().catch(() => null) as Parameters<typeof editTranscript>[2] | null;
        try {
          editTranscript(db, recording.eventId, body ?? {});
        } catch (error) {
          if (error instanceof NamingRefused) return c.json({ error: error.message }, error.status);
          throw error;
        }
        return c.json(readTranscript(db, recording).transcript);
      },
    )

    // Where the current transcript and another version differ; sends nothing.
    .get("/api/call-recordings/:id/transcript/compare", (c) => {
      const recording = recordingFor(db, c.req.param("id"));
      if (!recording) return c.json({ error: "Recording not found" }, 404);
      const otherId = c.req.query("with") ?? "";
      const current = currentRun(db, recording.eventId);
      const other = /^\d{1,15}$/.test(otherId) ? getRun(db, Number(otherId)) : null;
      if (!current || current.status !== "done" || current.response === null) return c.json({ error: "This recording has no finished transcript" }, 409);
      if (!other || other.event_id !== recording.eventId || other.id === current.id || other.status !== "done" || other.response === null) {
        return c.json({ error: "That version of the transcript is not available" }, 404);
      }
      const words = (run: RunRow) => comparisonWords(run, recording);
      const side = (run: RunRow, labelled: ReturnType<typeof words>) => ({
        ...runView(run, recording, false),
        speakerCount: new Set(labelled.filter((word) => word.isWord && word.speakerId !== null).map((word) => word.speakerId)).size,
      });
      const currentWords = words(current);
      const otherWords = words(other);
      const clock = wallClock(recording.startedAt, recording.timeZone, true);
      const carried = current.turn_speakers === null && other.turn_speakers === null && other.speaker_names === null
        ? carriedNames(currentWords, speakerNames(current), otherWords) : {};
      const labels = new Map(otherWords.map((word) => [word.speakerId, word.label]));
      const comparison: TranscriptComparison = {
        current: side(current, currentWords),
        other: side(other, otherWords),
        stretches: compareTranscripts(currentWords, otherWords, recording.source === EVENT_SOURCE).map((stretch) => ({ ...stretch, from: clock(stretch.start), to: clock(stretch.end) })),
        currentNames: speakerNames(current),
        carriedNames: Object.entries(carried)
          .map(([speakerId, name]) => ({ speakerId, label: labels.get(speakerId) ?? speakerId, name }))
          .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })),
      };
      return c.json(comparison);
    })

    // Makes a version the recording's transcript, or keeps the current one; sends nothing.
    .put(
      "/api/call-recordings/:id/transcript/current",
      bodyLimit({ maxSize: CHOICE_MAX_BYTES, onError: (c) => c.json({ error: "Request too large" }, 413) }),
      async (c) => {
        const recording = recordingFor(db, c.req.param("id"));
        if (!recording) return c.json({ error: "Recording not found" }, 404);
        const body = await c.req.json().catch(() => null) as { runId?: unknown; currentRunId?: unknown; newVersion?: unknown; names?: unknown; namesFrom?: unknown } | null;
        const seen = body?.newVersion as { id?: unknown; status?: unknown } | null | undefined;
        if (!Number.isSafeInteger(body?.runId) || !Number.isSafeInteger(body?.currentRunId) || (seen !== null && (!Number.isSafeInteger(seen?.id) || typeof seen?.status !== "string"))) {
          return c.json({ error: "A version, the current one and the new one seen are needed" }, 400);
        }
        try {
          chooseRun(db, recording.eventId, body?.runId as number, body?.currentRunId as number, seen as { id: number; status: string } | null, body?.names, body?.namesFrom);
        } catch (error) {
          if (error instanceof ChoiceRefused || error instanceof NamingRefused) return c.json({ error: error.message }, error.status);
          throw error;
        }
        return c.json(readTranscript(db, recording).transcript);
      },
    )

    .post("/api/call-recordings/:id/transcribe/estimate", bodyLimit({ maxSize: 32768 }), async (c) => {
      const recording = recordingFor(db, c.req.param("id"));
      if (!recording) return c.json({ error: "Recording not found" }, 404);
      const terms: unknown = await c.req.json().catch(() => null);
      if (!validKeyterms(terms)) return c.json({ error: "Invalid vocabulary" }, 400);
      return c.json(readTranscript(db, recording, terms).transcript.estimate);
    })

    .post("/api/call-recordings/:id/transcribe", bodyLimit({ maxSize: 32768 }), async (c) => {
      const recording = recordingFor(db, c.req.param("id"));
      if (!recording) return c.json({ error: "Recording not found" }, 404);
      const body = await c.req.json().catch(() => null) as { keyterms?: unknown; quote?: unknown; acceptPossibleCharge?: unknown; preparation?: unknown; engine?: unknown; speakerLimit?: unknown } | null;
      const call = recording.source === EVENT_SOURCE;
      const choices = runChoices(body, call);
      if (typeof choices === "string") return c.json({ error: choices }, 400);
      const { audio, model, limit } = choices;
      if (body?.keyterms === undefined) return c.json({ error: "Refresh Timeline and review the terms before transcribing." }, 409);
      if (!validKeyterms(body.keyterms)) return c.json({ error: "Invalid vocabulary" }, 400);
      const current = readTranscript(db, recording, body.keyterms);
      const refused = refusal(current, body);
      if (refused) return c.json({ error: refused }, 409);
      if (audio === "levelled" && current.transcript.levellingUnavailable) return c.json({ error: current.transcript.levellingUnavailable }, 409);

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
        runId = startRun(db, recording, audioSha256, scribeSettings(current.keyterms, model, call, limit), preparationFor(audio), credits, confirmation(current, body));
      } catch (error) {
        if (error instanceof RunChanged) return c.json({ error: error.message }, 409);
        throw error;
      }
      let queued: { deduped: boolean };
      try {
        queued = enqueueJob({ kind: JOB_KIND, source: recording.source, payload: { runId }, dedupeKey: dedupeKey(recording.eventId), maxAttempts: 1, trigger: "manual" });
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
