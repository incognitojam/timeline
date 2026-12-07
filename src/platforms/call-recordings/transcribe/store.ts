/**
 * Transcription runs in `call_transcripts`, and the guards that keep a call
 * from being paid for twice by accident.
 *
 * A run's life: the API inserts it as `sending` (a partial unique index
 * allows one live run per recording) and enqueues one job with a single
 * attempt. The job prepares the audio, then sets `sent_at` just before the
 * upload: a run with `sent_at` and no response may have been charged, so it
 * becomes `interrupted` and asking again needs a second confirmation. The
 * response is saved as received before anything reads it; the turns and
 * `events.content` are written last, together with `done`.
 *
 * Runs left `sending` by a job that is gone (a crash, a cancelled job) are
 * settled when the recording is next looked at, by `settleOrphan`.
 */
import type { Database } from "bun:sqlite";
import { getAppStateDb } from "../../../db/app-state";
import { parseIdentifier } from "../../../db/identities";
import { readRecording } from "../shared/recording";
import { EVENT_SOURCE } from "../parser";
import { renderContent, renderTurns, type Turn } from "./render";
import { SCRIBE_MODEL, type ScribeSettings } from "./scribe";

export const ENGINE = `elevenlabs/${SCRIBE_MODEL}`;
/**
 * Credits per minute of audio. ElevenLabs adds 20% when key terms are sent
 * (19 × 1.2 = 22.8); 23 is the rate the separate project measured with them.
 */
export const CREDITS_PER_MINUTE = 19;
export const CREDITS_PER_MINUTE_WITH_KEYTERMS = 23;
export const MIN_DURATION_MS = 10_000;
export const SILENT_ERROR = "The recording is silent, so nothing was sent";
export const JOB_KIND = "transcribe";

export type RunStatus = "sending" | "done" | "failed" | "interrupted";

export interface RunRow {
  id: number;
  event_id: number;
  audio_sha256: string;
  engine: string;
  settings: string;
  status: RunStatus;
  credits_estimate: number;
  requested_at: string;
  sent_at: string | null;
  finished_at: string | null;
  error: string | null;
  response: string | null;
  is_current: number;
}

export interface Recording {
  eventId: number;
  durationMs: number;
  startedAt: string;
  timeZone: string;
  /** The sha256 of the AMR original as received. */
  audioSha256: string | null;
  hasContent: boolean;
  people: string[];
}

export function dedupeKey(eventId: number): string {
  return `${JOB_KIND}:${eventId}`;
}

export function estimateCredits(durationMs: number, keyterms: readonly string[]): number {
  const rate = keyterms.length > 0 ? CREDITS_PER_MINUTE_WITH_KEYTERMS : CREDITS_PER_MINUTE;
  return Math.ceil((durationMs / 60_000) * rate);
}

export function readRecordingEvent(db: Database, eventId: number): Recording | null {
  const row = db
    .prepare(
      `SELECT e.id, e.duration_ms, e.timestamp, e.content, e.people, e.raw_data,
              (SELECT a.content_hash FROM attachments a
               WHERE a.event_id = e.id AND a.status = 'stored' AND a.mime_type LIKE 'audio/amr%'
               ORDER BY a.id LIMIT 1) AS audio_sha256
       FROM events e WHERE e.id = ? AND e.source = ?`,
    )
    .get(eventId, EVENT_SOURCE) as {
    id: number;
    duration_ms: number | null;
    timestamp: string | null;
    content: string | null;
    people: string | null;
    raw_data: string | null;
    audio_sha256: string | null;
  } | null;
  if (!row) return null;
  const recording = readRecording(row.raw_data);
  if (!recording || row.timestamp === null || row.duration_ms === null) return null;
  let people: string[] = [];
  try {
    const parsed = JSON.parse(row.people ?? "[]") as unknown;
    if (Array.isArray(parsed)) people = parsed.filter((person): person is string => typeof person === "string");
  } catch {
    people = [];
  }
  return {
    eventId: row.id,
    durationMs: row.duration_ms,
    startedAt: row.timestamp,
    timeZone: recording.time_zone,
    audioSha256: row.audio_sha256,
    hasContent: row.content !== null && row.content !== "",
    people,
  };
}

/** A name Scribe accepts as a key term: at most 50 characters and 5 words, none of `<>{}[]\`. */
function isKeyterm(name: string): boolean {
  return name.length > 0 && name.length <= 50 && name.split(/\s+/).length <= 5 && !/[<>{}[\]\\]/.test(name) && /\p{L}/u.test(name);
}

/** The owner's name and the other party's, where Timeline knows them, to send as Scribe key terms. */
export function keytermsFor(db: Database, recording: Recording): string[] {
  const owner = db.prepare("SELECT display_name FROM contacts WHERE is_self = 1").get() as { display_name: string | null } | null;
  const names = [owner?.display_name ?? null];
  for (const person of recording.people) {
    const identity = parseIdentifier(person);
    if (!identity) continue;
    const row = db
      .prepare(
        `SELECT COALESCE(c.display_name, i.display_name) AS name, COALESCE(c.is_self, 0) AS is_self
         FROM identities i LEFT JOIN contacts c ON c.id = i.contact_id
         WHERE i.platform = ? AND i.platform_id = ?`,
      )
      .get(identity.platform, identity.platformId) as { name: string | null; is_self: number } | null;
    if (row && !row.is_self) names.push(row.name);
  }
  const terms: string[] = [];
  for (const name of names) {
    const term = name?.trim().replace(/\s+/g, " ");
    if (term && isKeyterm(term) && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

export function currentRun(db: Database, eventId: number): RunRow | null {
  return db
    .prepare("SELECT * FROM call_transcripts WHERE event_id = ? AND is_current = 1 ORDER BY id DESC LIMIT 1")
    .get(eventId) as RunRow | null;
}

export function getRun(db: Database, id: number): RunRow | null {
  return db.prepare("SELECT * FROM call_transcripts WHERE id = ?").get(id) as RunRow | null;
}

export function isJobActive(eventId: number, appDb: Database = getAppStateDb()): boolean {
  return appDb
    .prepare("SELECT 1 FROM jobs WHERE kind = ? AND dedupe_key = ? AND status IN ('queued', 'running') LIMIT 1")
    .get(JOB_KIND, dedupeKey(eventId)) !== null;
}

function now(): string {
  return new Date().toISOString();
}

/**
 * Whether an earlier run of this recording stopped while sending, so
 * ElevenLabs may already have charged for it. Asking again then needs a
 * confirmation that says so, whatever happened to later attempts.
 */
export function possiblyCharged(db: Database, eventId: number): boolean {
  return db.prepare("SELECT 1 FROM call_transcripts WHERE event_id = ? AND status = 'interrupted' LIMIT 1").get(eventId) !== null;
}

/**
 * How long a sent run's credits are held back from the balance. ElevenLabs'
 * balance lags behind a run by an unmeasured time; ten minutes is a guess.
 */
const BALANCE_LAG_MS = 10 * 60_000;

/**
 * Credits the balance may not show as spent yet: runs sent recently and, with
 * `queued`, runs still waiting to be sent.
 */
export function reservedCredits(db: Database, options: { queued: boolean; except?: number }): number {
  const since = new Date(Date.now() - BALANCE_LAG_MS).toISOString();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(credits_estimate), 0) AS credits FROM call_transcripts
       WHERE id != ? AND (sent_at >= ? OR (? AND status = 'sending' AND sent_at IS NULL))`,
    )
    .get(options.except ?? -1, since, options.queued ? 1 : 0) as { credits: number };
  return row.credits;
}

/** Settles every run left `sending` by a job that is gone, so none holds credits back. */
export function settleOrphans(db: Database, appDb: Database = getAppStateDb()): void {
  for (const run of db.prepare("SELECT * FROM call_transcripts WHERE status = 'sending'").all() as RunRow[]) settleOrphan(db, run, appDb);
}

export class RunChanged extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunChanged";
  }
}

/**
 * Inserts a `sending` run, retiring the failed or interrupted run before it.
 * `confirmedRunId` is the current run the person saw when they confirmed, or
 * null for none: if another run has started since, nothing is inserted and
 * RunChanged is thrown.
 */
export function startRun(
  db: Database,
  recording: Recording,
  audioSha256: string,
  settings: ScribeSettings,
  credits: number,
  confirmedRunId: number | null,
): number {
  return db.transaction(() => {
    const current = currentRun(db, recording.eventId);
    if ((current?.id ?? null) !== confirmedRunId) throw new RunChanged("Another attempt started since; check the recording and confirm again");
    if (current && (current.status === "sending" || current.status === "done")) {
      throw new RunChanged("This recording is already transcribed or being transcribed");
    }
    db.prepare(
      "UPDATE call_transcripts SET is_current = 0 WHERE event_id = ? AND is_current = 1 AND status IN ('failed', 'interrupted')",
    ).run(recording.eventId);
    const inserted = db
      .prepare(
        `INSERT INTO call_transcripts (event_id, audio_sha256, engine, settings, status, credits_estimate, requested_at)
         VALUES (?, ?, ?, ?, 'sending', ?, ?)
         ON CONFLICT DO NOTHING RETURNING id`,
      )
      .get(recording.eventId, audioSha256, `elevenlabs/${settings.model_id}`, JSON.stringify(settings), credits, now()) as { id: number } | null;
    if (!inserted) throw new RunChanged("This recording is already transcribed or being transcribed");
    return inserted.id;
  }).immediate();
}

/**
 * Removes a run whose job could not be enqueued, and makes the run it
 * retired current again. Nothing was sent.
 */
export function discardUnsentRun(db: Database, id: number): void {
  db.transaction(() => {
    const run = getRun(db, id);
    if (!run || run.status !== "sending" || run.sent_at !== null) return;
    db.prepare("DELETE FROM call_transcripts WHERE id = ?").run(id);
    db.prepare(
      `UPDATE call_transcripts SET is_current = 1
       WHERE id = (SELECT MAX(id) FROM call_transcripts WHERE event_id = ?) AND status IN ('failed', 'interrupted')`,
    ).run(run.event_id);
  }).immediate();
}

/** Marks the run as being sent. False when it is no longer waiting to be sent. */
export function claimSend(db: Database, id: number): boolean {
  return db.prepare("UPDATE call_transcripts SET sent_at = ? WHERE id = ? AND status = 'sending' AND sent_at IS NULL").run(now(), id).changes === 1;
}

/** Fails a run that was never sent. */
export function markUnsent(db: Database, id: number, error: string): void {
  db.prepare(
    "UPDATE call_transcripts SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'sending' AND sent_at IS NULL AND response IS NULL",
  ).run(error, now(), id);
}

/** Fails a sent run that ElevenLabs refused before transcribing, or whose response cannot be used. */
export function markFailed(db: Database, id: number, error: string): void {
  db.prepare("UPDATE call_transcripts SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'sending'").run(error, now(), id);
}

export function markInterrupted(db: Database, id: number, error: string): void {
  db.prepare("UPDATE call_transcripts SET status = 'interrupted', error = ?, finished_at = ? WHERE id = ? AND status = 'sending' AND response IS NULL").run(error, now(), id);
}

/** Keeps the paid response before anything reads it, whatever has become of the run meanwhile. */
export function saveResponse(db: Database, id: number, response: string): void {
  db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(response, id);
}

/** The run's turns, from its saved response. */
export function runTurns(run: RunRow, recording: Recording): Turn[] {
  if (run.response === null) throw new Error(`Transcript run ${run.id} has no response`);
  return renderTurns(JSON.parse(run.response) as unknown, recording.startedAt, recording.timeZone);
}

class EventHasText extends Error {}

/**
 * Writes the transcript to the event and marks the run done, in one
 * transaction. A run settled as interrupted whose response arrived after all
 * is finished too, while it is still current. A response that cannot be
 * read, or an event that gained text meanwhile, fails the run and leaves the
 * event as it was; the response stays.
 */
export function finishRun(db: Database, id: number): void {
  const run = getRun(db, id);
  if (!run || run.response === null || run.is_current !== 1 || (run.status !== "sending" && run.status !== "interrupted")) return;
  const recording = readRecordingEvent(db, run.event_id);
  let content: string;
  try {
    if (!recording) throw new Error("The recording is gone");
    content = renderContent(runTurns(run, recording));
  } catch {
    failWithResponse(db, id, "Transcribed, but the transcript could not be read; the response is kept");
    return;
  }
  try {
    db.transaction(() => {
      const done = db
        .prepare(
          `UPDATE call_transcripts SET status = 'done', error = NULL, finished_at = ?
           WHERE id = ? AND is_current = 1 AND status IN ('sending', 'interrupted') AND response IS NOT NULL`,
        )
        .run(now(), id);
      if (done.changes !== 1) return;
      const written = db
        .prepare("UPDATE events SET content = ? WHERE id = ? AND source = ? AND (content IS NULL OR content = '')")
        .run(content, run.event_id, EVENT_SOURCE);
      if (written.changes !== 1) throw new EventHasText();
    }).immediate();
  } catch (error) {
    if (!(error instanceof EventHasText)) throw error;
    failWithResponse(db, id, "Transcribed, but the recording already had text, so it was left as it was; the response is kept");
  }
}

function failWithResponse(db: Database, id: number, error: string): void {
  db.prepare("UPDATE call_transcripts SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status IN ('sending', 'interrupted')").run(error, now(), id);
}

/**
 * Settles a `sending` run whose job is no longer queued or running: one with
 * a saved response is finished, one that was being sent is interrupted, and
 * one never sent failed. The run is read again under the write lock, so the
 * worker cannot mark it sent in between. Returns the run as it stands after.
 */
export function settleOrphan(db: Database, run: RunRow, appDb: Database = getAppStateDb()): RunRow {
  if (run.status !== "sending" || isJobActive(run.event_id, appDb)) return run;
  const settled = db.transaction(() => {
    const current = getRun(db, run.id);
    if (!current || current.status !== "sending") return false;
    if (current.response !== null) return true;
    if (current.sent_at !== null) markInterrupted(db, run.id, "The service stopped while sending; ElevenLabs may have charged for it");
    else markUnsent(db, run.id, "The service stopped before sending; nothing was charged");
    return false;
  }).immediate();
  if (settled) finishRun(db, run.id);
  return getRun(db, run.id) ?? run;
}
