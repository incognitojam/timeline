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
 * settled when the recording is next looked at, by `settleOrphan`, as is an
 * interrupted run whose response was saved but not yet finished.
 */
import type { Database } from "bun:sqlite";
import { getAppStateDb } from "../../../db/app-state";
import { parseIdentifier } from "../../../db/identities";
import { readRecording } from "../shared/recording";
import { EVENT_SOURCE } from "../parser";
import { renderContent, renderTurns, type SpeakerNames, type Turn } from "./render";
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
  /** JSON SpeakerNames, or null while no speaker is named. */
  speaker_names: string | null;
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

/** The people on the call as Timeline knows them: the owner's name, and the other parties' names. */
export function partiesFor(db: Database, recording: Recording): { self: string | null; others: string[] } {
  const owner = db.prepare("SELECT display_name FROM contacts WHERE is_self = 1").get() as { display_name: string | null } | null;
  const others: string[] = [];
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
    const name = row?.name?.trim().replace(/\s+/g, " ");
    if (row && !row.is_self && name && !others.includes(name)) others.push(name);
  }
  return { self: owner?.display_name?.trim().replace(/\s+/g, " ") || null, others };
}

/** The owner's name and the other party's, where Timeline knows them, to send as Scribe key terms. */
export function keytermsFor(db: Database, recording: Recording): string[] {
  const parties = partiesFor(db, recording);
  const terms: string[] = [];
  for (const name of [parties.self, ...parties.others]) {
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

/** Settles every run `settleOrphan` would, so none holds credits back or leaves a saved response unused. */
export function settleOrphans(db: Database, appDb: Database = getAppStateDb()): void {
  const runs = db.prepare("SELECT * FROM call_transcripts WHERE status = 'sending' OR (status = 'interrupted' AND response IS NOT NULL AND is_current = 1)").all() as RunRow[];
  for (const run of runs) settleOrphan(db, run, appDb);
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
    // A response that arrived since, even one that could not be read, makes asking again pointless.
    if (current && current.response !== null) throw new RunChanged("An answer for this recording arrived since; check the recording and confirm again");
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

/** The names stored on a run; anything that is not a map of strings counts as none. */
export function speakerNames(run: RunRow): SpeakerNames {
  if (run.speaker_names === null) return {};
  try {
    const parsed = JSON.parse(run.speaker_names) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

/** The run's turns, from its saved response, with `names` (by default the run's own). */
export function runTurns(run: RunRow, recording: Recording, names: SpeakerNames = speakerNames(run), fold = true): Turn[] {
  if (run.response === null) throw new Error(`Transcript run ${run.id} has no response`);
  return renderTurns(JSON.parse(run.response) as unknown, recording.startedAt, recording.timeZone, names, fold);
}

/** Why naming speakers was refused. The message is fixed text, never a name. */
export class NamingRefused extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = "NamingRefused";
  }
}

const MAX_NAME_LENGTH = 80;
/** More names than any call has speakers is refused before any is read. */
const MAX_NAMES = 32;

/** A name as stored: trimmed, single-spaced, and safe in a `HH:MM Name: text` line. */
function cleanName(value: unknown): string {
  if (typeof value !== "string") throw new NamingRefused("A speaker's name must be text", 400);
  const name = value.trim().replace(/\s+/g, " ");
  if (name === "") throw new NamingRefused("A speaker's name cannot be empty", 400);
  if (name.length > MAX_NAME_LENGTH) throw new NamingRefused(`A speaker's name can be at most ${MAX_NAME_LENGTH} characters`, 400);
  // SQLite would store a lone surrogate as U+FFFD in `content` but not in the JSON, and the guard would never match again.
  if (/\p{Cs}/u.test(name)) throw new NamingRefused("A speaker's name is not valid text", 400);
  // A colon would read as the end of the name in `content`; control characters would break its lines, and bidi controls reorder them.
  // Other format characters (zero-width joiners, soft hyphens) belong to real names and stay.
  if (/[:\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(name)) {
    throw new NamingRefused("A speaker's name cannot contain a colon, a control character or a direction mark", 400);
  }
  return name;
}

/** Whether `name` can be stored as given, so the card offers only names a save would accept. */
export function isStorableName(name: string): boolean {
  try {
    return cleanName(name) === name;
  } catch {
    return false;
  }
}

/** The run's stored names, refusing rather than guessing when they cannot be read exactly. */
function storedNamesStrict(run: RunRow): SpeakerNames {
  if (run.speaker_names === null) return {};
  try {
    return readNames(JSON.parse(run.speaker_names) as unknown, (value) => {
      if (typeof value !== "string") throw new Error("not text");
      return value;
    });
  } catch {
    throw new NamingRefused("The saved names cannot be read, so they were left as they are", 409);
  }
}

function readNames(input: unknown, clean: (value: unknown) => string): SpeakerNames {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new NamingRefused("Names must be a map of speakers to names", 400);
  const entries = Object.entries(input);
  if (entries.length > MAX_NAMES) throw new NamingRefused("Too many names", 400);
  const names: SpeakerNames = Object.create(null);
  for (const [id, value] of entries) names[id] = clean(value);
  return names;
}

function sameNames(a: SpeakerNames, b: SpeakerNames): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && b[key] === a[key]);
}

/**
 * Replaces the names of the current, done run's speakers with `names` (by
 * Scribe speaker_id; an empty map clears them) and re-renders the event's
 * `content` from the saved response. Nothing is sent anywhere. `previous` is
 * the names the editor saw: a replacement made from a stale view is refused
 * rather than dropping names saved meanwhile. Refused too when the event's
 * text is no longer what the run rendered, so text written by anything else
 * is never overwritten. Returns the run as it stands after.
 */
export function setSpeakerNames(db: Database, eventId: number, input: unknown, previousInput: unknown): RunRow {
  const names = readNames(input, cleanName);
  const previous = readNames(previousInput, (value) => {
    if (typeof value !== "string") throw new NamingRefused("A speaker's name must be text", 400);
    return value;
  });
  return db.transaction(() => {
    const run = currentRun(db, eventId);
    if (!run || run.status !== "done" || run.response === null) throw new NamingRefused("This recording has no finished transcript", 409);
    if (!sameNames(previous, storedNamesStrict(run))) throw new NamingRefused("The names were changed in another window; check them and try again", 409);
    const recording = readRecordingEvent(db, eventId);
    if (!recording) throw new NamingRefused("Recording not found", 404);
    let before: Turn[];
    try {
      before = runTurns(run, recording);
    } catch {
      throw new NamingRefused("The transcript could not be read", 409);
    }
    const speakers = new Set(before.map((turn) => turn.speakerId));
    for (const id of Object.keys(names)) {
      if (!speakers.has(id)) throw new NamingRefused("A name was given for a speaker this transcript does not have", 400);
    }
    const after = renderContent(runTurns(run, recording, names));
    const event = db.prepare("SELECT content FROM events WHERE id = ? AND source = ?").get(eventId, EVENT_SOURCE) as { content: string | null } | null;
    // Text written before stray speakers were folded is still the run's own, and naming rewrites it folded.
    if (event?.content !== renderContent(before) && event?.content !== renderContent(runTurns(run, recording, undefined, false))) {
      throw new NamingRefused("The recording's text has changed since it was transcribed, so it was left as it was", 409);
    }
    db.prepare("UPDATE call_transcripts SET speaker_names = ? WHERE id = ?").run(Object.keys(names).length > 0 ? JSON.stringify(names) : null, run.id);
    db.prepare("UPDATE events SET content = ? WHERE id = ? AND source = ?").run(after, eventId, EVENT_SOURCE);
    return getRun(db, run.id) as RunRow;
  }).immediate();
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
 * worker cannot mark it sent in between. An interrupted run whose late
 * response was saved by a job that stopped before finishing it is finished
 * too; `finishRun` guards that against a running job doing the same. Returns
 * the run as it stands after.
 */
export function settleOrphan(db: Database, run: RunRow, appDb: Database = getAppStateDb()): RunRow {
  if (run.status === "interrupted" && run.response !== null) {
    finishRun(db, run.id);
    return getRun(db, run.id) ?? run;
  }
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
