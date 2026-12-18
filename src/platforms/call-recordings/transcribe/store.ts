/**
 * Transcription runs in `call_transcripts`, and the guards that keep a call
 * from being paid for twice by accident.
 *
 * A run's life: the API inserts it as `sending` (a partial unique index
 * allows one `sending` run per recording) and enqueues one job with a single
 * attempt. The job prepares the audio, then sets `sent_at` just before the
 * upload: a run with `sent_at` and no response may have been charged, so it
 * becomes `interrupted` and asking again needs a second confirmation. The
 * response is saved as received before anything reads it; the turns and
 * `events.content` are written last, together with `done`.
 *
 * Runs left `sending` by a job that is gone (a crash, a cancelled job) are
 * settled when the recording is next looked at, by `settleOrphan`, as is an
 * interrupted run whose response was saved but not yet finished.
 *
 * One run is current (`is_current`): the recording's transcript, or the
 * attempt at one. Once it is done, a further run is a new version made beside
 * it: it is never current while it runs, and when done it waits until the
 * owner compares the two and chooses (`chooseRun`). The run not chosen is
 * kept, so the choice can be undone. One version is in play at a time: none
 * is started while another is being made or waits, and no choice is made
 * while one is being made, so a paid version is never left unreachable.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { isKeyterm, MAX_KEYTERMS, validKeyterms } from "../../../shared/keyterms";
import { getAppStateDb } from "../../../db/app-state";
import { hiddenEventExclusionClause } from "../../../db/events";
import { recordingContactId } from "../../../shared/recording-contacts";
import { parseIdentifier } from "../../../db/identities";
import { PHONE_IDENTITY_PLATFORM } from "../../../lib/phone";
import { pixelRecorderMeta } from "../../pixel-recorder/meta";
import { type GoogleWord, googleText, passages } from "../../pixel-recorder/shared/transcript";
import { MAX_SCRIBE_SPEAKERS, readRecording } from "../shared/recording";
import { EVENT_SOURCE } from "../parser";
import { wallClock } from "../../../shared/recordings";
import { type TranscriptCorrection, transcriptMatches, validCorrectionText } from "../../../shared/transcript-corrections";
import { labelledWords, renderContent, renderTurns, turnBoundaries, type SpeakerNames, type Turn, type TurnSpeakers } from "./render";
import { LEVELLING_FILTER, type Preparation } from "./audio";
import { SCRIBE_MODEL, type ScribeSettings } from "./scribe";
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
  /** JSON TurnSpeakers, shared by local speaker assignments and word corrections. */
  turn_speakers: string | null;
  is_current: number;
  /** When the owner last chose this run over another; null for one never compared. */
  dismissed_at: string | null;
  /** When the owner last chose another run over this one while it was current; null for one never replaced. */
  replaced_at: string | null;
  /** JSON Preparation. */
  preparation: string;
}

export const GOOGLE_ENGINE = "Google Recorder";

export interface Recording {
  source: string;
  eventId: number;
  durationMs: number;
  startedAt: string;
  timeZone: string;
  /** The sha256 of the original audio as received. */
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
      `SELECT e.id, e.source, e.duration_ms, e.timestamp, e.content, e.people, e.raw_data,
              (SELECT a.content_hash FROM attachments a
               WHERE a.event_id = e.id AND a.status = 'stored' AND CASE WHEN e.source = ? THEN a.mime_type = 'audio/mp4' ELSE a.mime_type LIKE 'audio/amr%' END
               ORDER BY a.id LIMIT 1) AS audio_sha256
       FROM events e WHERE e.id = ? AND e.source IN (?, ?)`,
    )
    .get(pixelRecorderMeta.id, eventId, EVENT_SOURCE, pixelRecorderMeta.id) as {
    source: string;
    id: number;
    duration_ms: number | null;
    timestamp: string | null;
    content: string | null;
    people: string | null;
    raw_data: string | null;
    audio_sha256: string | null;
  } | null;
  if (!row) return null;
  let recording: { time_zone?: unknown } | null;
  try {
    recording = row.source === pixelRecorderMeta.id ? JSON.parse(row.raw_data ?? "null") : readRecording(row.raw_data);
  } catch {
    return null;
  }
  if (typeof recording?.time_zone !== "string" || row.timestamp === null || row.duration_ms === null) return null;
  let people: string[] = [];
  try {
    const parsed = JSON.parse(row.people ?? "[]") as unknown;
    if (Array.isArray(parsed)) people = parsed.filter((person): person is string => typeof person === "string");
  } catch {
    people = [];
  }
  return {
    source: row.source,
    eventId: row.id,
    durationMs: row.duration_ms,
    startedAt: row.timestamp,
    timeZone: recording.time_zone,
    audioSha256: row.audio_sha256,
    hasContent: row.content !== null && row.content !== "",
    people,
  };
}

function partyName(name: string | null | undefined) {
  return name?.trim().replace(/\s+/g, " ") || null;
}

function otherParties(db: Database, people: string[]) {
  const others: string[] = [];
  // Only one linked phone contact can supply corrections. A second person
  // rules them out even when unnamed or when both display names coincide.
  const callers = new Set<number | null>();
  let hidden = false;
  for (const person of people) {
    const identity = parseIdentifier(person);
    if (!identity || identity.platform === "contact") {
      callers.add(null);
      continue;
    }
    const row = db
      .prepare(
        `SELECT c.id, COALESCE(c.display_name, i.display_name) AS name, COALESCE(c.is_self, 0) AS is_self, c.hidden
         FROM identities i LEFT JOIN contacts c ON c.id = i.contact_id
         WHERE i.platform = ? AND i.platform_id = ?`,
      )
      .get(identity.platform, identity.platformId) as { id: number | null; name: string | null; is_self: number; hidden: number | null } | null;
    if (identity.platform !== PHONE_IDENTITY_PLATFORM) callers.add(null);
    else if (!row?.is_self) callers.add(row?.id ?? null);
    if (row?.hidden) {
      hidden = true;
      continue;
    }
    const name = partyName(row?.name);
    if (row && !row.is_self && name && !others.includes(name)) others.push(name);
  }
  const [callerId] = callers;
  return { others, hidden, callerId: !hidden && callers.size === 1 ? callerId : null };
}

/** The people on the call as Timeline knows them: the owner's name, and the other parties' names. */
export function partiesFor(db: Database, recording: Recording) {
  if (recording.source === pixelRecorderMeta.id) return { self: null, others: [], hidden: false, callerId: null };
  const owner = db.prepare("SELECT display_name FROM contacts WHERE is_self = 1 AND hidden = 0").get() as { display_name: string | null } | null;
  const self = partyName(owner?.display_name);
  const parties = otherParties(db, recording.people);
  const manual = recording.people.map(recordingContactId).find(id => id !== undefined);
  if (manual !== undefined) {
    const contact = db.query<{ name: string }, [number]>(
      "SELECT display_name AS name FROM contacts WHERE id = ? AND hidden = 0 AND is_self = 0"
    ).get(manual);
    const name = partyName(contact?.name);
    return { self, others: name ? [name] : [], hidden: parties.hidden || !name, manual: true, callerId: null };
  }
  return { self, ...parties };
}

/** Proposed spellings to review before sending. */
export function keytermsFor(db: Database, recording: Recording, parties: ReturnType<typeof partiesFor>, run: RunRow | null) {
  const terms: string[] = [];
  // A local correction can suggest a speaker without adding their name to Scribe's input.
  for (const term of parties.manual ? [parties.self] : [parties.self, ...parties.others]) {
    if (term && isKeyterm(term) && !terms.includes(term)) terms.push(term);
    if (terms.length === MAX_KEYTERMS) break;
  }
  const corrections = run ? [] : correctedTermsFor(db, recording, parties);
  return { suggestions: terms.concat(corrections), correctedTerms: corrections.length ? corrections : undefined };
}

function visibleRecording(db: Database, eventId: number) {
  return db.query<{ hiddenOwner: string | null }, [string, number]>(
    `SELECT CASE WHEN e.source = ? THEN (SELECT display_name FROM contacts WHERE is_self = 1 AND hidden = 1) END AS hiddenOwner
     FROM events e WHERE e.id = ? AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")}`
  ).get(EVENT_SOURCE, eventId);
}

/** Follow each replacement through later edits in its turn. A partial
 * overwrite retires that occurrence, even if the same phrase occurs elsewhere. */
function survivingTerms(edits: TurnSpeakers) {
  type Span = { start: number; end: number; batch: number };
  const byTurn = new Map<string, Span[]>();
  const batches = edits.batches?.slice(-50) ?? [];
  batches.forEach(({ find, replace, startsByTurn }, batch) => {
    for (const [turn, starts] of Object.entries(startsByTurn)) {
      const old = byTurn.get(turn) ?? [];
      const next: Span[] = [];
      let offset = 0;
      let i = 0;
      const keepUntil = (limit: number) => {
        while (i < old.length && old[i].end <= limit) {
          const span = old[i++];
          next.push({ start: span.start + offset, end: span.end + offset, batch: span.batch });
        }
      };
      for (const start of starts) {
        keepUntil(start);
        while (i < old.length && old[i].start < start + find.length) i++;
        next.push({ start: start + offset, end: start + offset + replace.length, batch });
        offset += replace.length - find.length;
      }
      keepUntil(Infinity);
      byTurn.set(turn, next);
    }
  });
  const active = new Set([...byTurn.values()].flatMap(spans => spans.map(span => span.batch)));
  return batches.filter((_, i) => active.has(i)).reverse().map(batch => batch.replace);
}

function shortSpelling(text: string) {
  const words = text.split(" ");
  return isKeyterm(text) && text.length <= 40 && words.length <= 3
    && words.every(word => /^\p{L}[\p{L}\p{M}]*(?:['’&-]\p{L}[\p{L}\p{M}]*)?$/u.test(word));
}

/** Read only local edit histories, never Scribe's response or the call text. */
function correctedTermsFor(db: Database, recording: Recording, parties: ReturnType<typeof partiesFor>): string[] {
  if (recording.source !== EVENT_SOURCE || parties.callerId == null
      || visibleRecording(db, recording.eventId)?.hiddenOwner !== null) return [];
  const calls = db.query<{ edits: string }, [string, number, string, string, string]>(`
    WITH phones AS (
      SELECT i.platform || ':' || i.platform_id AS person, c.is_self
      FROM identities i JOIN contacts c ON c.id = i.contact_id
      WHERE i.platform = ? AND c.hidden = 0 AND (c.id = ? OR c.is_self = 1)
    ), earlier AS (
      SELECT DISTINCT event_id FROM event_people WHERE person IN (SELECT person FROM phones WHERE is_self = 0)
        AND source = ? AND timestamp < ?
    )
    SELECT t.turn_speakers AS edits
    FROM earlier CROSS JOIN call_transcripts t ON t.event_id = earlier.event_id
      CROSS JOIN events e ON e.id = t.event_id
    WHERE t.is_current = 1 AND t.status = 'done' AND t.engine LIKE 'elevenlabs/%'
      AND length(t.turn_speakers) <= 65536 AND json_type(t.turn_speakers, '$.batches') = 'array'
      AND e.source = ? AND e.source_deleted_observed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM json_each(e.people) WHERE type <> 'text' OR value NOT IN (SELECT person FROM phones))
      AND ${hiddenEventExclusionClause("e")}
    ORDER BY e.timestamp DESC, e.id DESC LIMIT 20
  `).all(PHONE_IDENTITY_PLATFORM, parties.callerId, EVENT_SOURCE, recording.startedAt, EVENT_SOURCE);
  if (!calls.length) return [];
  const seen = new Set([parties.self, ...parties.others].map(term => term?.normalize().toLowerCase()));
  for (const row of db.query<{ display_name: string }, []>("SELECT display_name FROM contacts WHERE hidden = 1").all()) {
    seen.add(partyName(row.display_name)?.normalize().toLowerCase());
  }
  const result: string[] = [];
  for (const call of calls) {
    for (const term of survivingTerms(JSON.parse(call.edits))) {
      const key = term.normalize().toLowerCase();
      if (!shortSpelling(term) || seen.has(key)) continue;
      seen.add(key);
      result.push(term);
      if (result.length === 8) return result;
    }
  }
  return result;
}

export function runKeyterms(db: Database, run: RunRow | null, suggestions: string[]): string[] {
  if (!run || run.engine === GOOGLE_ENGINE) return suggestions;
  const { keyterms } = JSON.parse(run.settings) as Partial<ScribeSettings>;
  if (!validKeyterms(keyterms)) return suggestions;
  // Direct links can open hidden or source-deleted recordings. Saved terms
  // have no contact IDs, so only reuse names already visible there.
  const shared = keyterms.filter(term => suggestions.includes(term));
  if (shared.length === keyterms.length) return keyterms;
  const visible = visibleRecording(db, run.event_id);
  if (!visible) return shared;
  const hiddenOwner = partyName(visible.hiddenOwner);
  return hiddenOwner ? keyterms.filter(term => term !== hiddenOwner) : keyterms;
}

/** Register the embedded version on first use, including recordings imported before version support. */
export function ensureGoogleRun(db: Database, recording: Recording) {
  if (recording.source !== pixelRecorderMeta.id || currentRun(db, recording.eventId)) return;
  db.prepare(`INSERT INTO call_transcripts
    (event_id, audio_sha256, engine, settings, status, credits_estimate, requested_at, finished_at, response)
    SELECT id, source_id, ?, '{}', 'done', 0, timestamp, timestamp, json_extract(raw_data, '$.words')
    FROM events WHERE id = ? AND source = ? AND json_array_length(raw_data, '$.words') > 0
    ON CONFLICT DO NOTHING`).run(GOOGLE_ENGINE, recording.eventId, pixelRecorderMeta.id);
}

export function currentRun(db: Database, eventId: number): RunRow | null {
  return db
    .prepare("SELECT * FROM call_transcripts WHERE event_id = ? AND is_current = 1 ORDER BY id DESC LIMIT 1")
    .get(eventId) as RunRow | null;
}

/**
 * The version asked for beside the current, done run and not yet chosen or
 * set aside, whatever its state, or null: the recording's newest run, unless
 * it is the current one, one it replaced, or one dismissed.
 */
export function newVersionRun(db: Database, current: RunRow): RunRow | null {
  if (current.status !== "done") return null;
  const latest = db.prepare("SELECT * FROM call_transcripts WHERE event_id = ? ORDER BY id DESC LIMIT 1").get(current.event_id) as RunRow | null;
  return latest && latest.is_current === 0 && latest.replaced_at === null && latest.dismissed_at === null ? latest : null;
}

/** The version the owner most recently replaced with another, to switch back to, or null. */
export function previousRun(db: Database, current: RunRow): RunRow | null {
  return db
    .prepare(
      `SELECT * FROM call_transcripts WHERE event_id = ? AND is_current = 0 AND status = 'done' AND response IS NOT NULL AND replaced_at IS NOT NULL
       ORDER BY replaced_at DESC, id DESC LIMIT 1`,
    )
    .get(current.event_id) as RunRow | null;
}

/** Finished alternatives, including versions the owner set aside without activating. */
export function savedRuns(db: Database, eventId: number): RunRow[] {
  return db.prepare(
    `SELECT * FROM call_transcripts WHERE event_id = ? AND is_current = 0 AND status = 'done'
     AND (replaced_at IS NOT NULL OR dismissed_at IS NOT NULL) ORDER BY id DESC`,
  ).all(eventId) as RunRow[];
}

/** The id of the recording's newest run, whatever its state, or null. */
export function latestRunId(db: Database, eventId: number): number | null {
  return (db.prepare("SELECT MAX(id) AS id FROM call_transcripts WHERE event_id = ?").get(eventId) as { id: number | null }).id;
}

/** How the run's audio was prepared; throws for a value no version of Timeline wrote. */
export function runPreparation(run: RunRow): Preparation {
  const parsed = JSON.parse(run.preparation) as Partial<{ audio: unknown; filter: unknown }>;
  if (parsed.audio === "original") return { audio: "original" };
  if (parsed.audio === "levelled" && typeof parsed.filter === "string") return { audio: "levelled", filter: parsed.filter };
  throw new Error(`Transcript run ${run.id} has an unknown preparation`);
}

/**
 * Why the run was made with inputs a new run would not use: a model that is
 * no longer the default, or levelling settings that have changed since. Null
 * when a new run with the same choices would be made the same way.
 */
export function olderInputs(run: RunRow): "model" | "levelling" | null {
  if (run.engine === GOOGLE_ENGINE) return null;
  if (run.engine !== `elevenlabs/${SCRIBE_MODEL}`) return "model";
  const preparation = runPreparation(run);
  if (preparation.audio === "levelled" && preparation.filter !== LEVELLING_FILTER) return "levelling";
  return null;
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

/** Settles every run `settleOrphan` would, of one recording or all, so none holds credits back or leaves a saved response unused. */
export function settleOrphans(db: Database, eventId?: number): void {
  // A retired run's late response is kept but never used, so only the current run and the newest, which may be a version, are looked at.
  const unsettled = `(status = 'sending' OR (status = 'interrupted' AND response IS NOT NULL
    AND (is_current = 1 OR id = (SELECT MAX(id) FROM call_transcripts AS later WHERE later.event_id = call_transcripts.event_id))))`;
  const runs = eventId === undefined
    ? db.prepare(`SELECT * FROM call_transcripts WHERE ${unsettled}`).all()
    : db.prepare(`SELECT * FROM call_transcripts WHERE event_id = ? AND ${unsettled}`).all(eventId);
  for (const run of runs as RunRow[]) settleOrphan(db, run);
}

export class RunChanged extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunChanged";
  }
}

/** What the person saw when they confirmed a paid run. */
export interface Confirmed {
  /** The current run, or null for none. */
  runId: number | null;
  /** Its state then; a failed attempt that finished late would otherwise turn a retry into a new version. */
  runStatus: RunStatus | null;
  /** The newest run of the recording, or null for none; beside a done transcript, whose id stays the same while versions are made, any of which may have been charged. */
  latestId: number | null;
  /** They confirmed paying again after a possible charge. */
  acceptedCharge: boolean;
}

/**
 * Whether the run holds an answer not yet finished: the job, on its own
 * connection, may save one after a request settled runs, and the run stays
 * interrupted until it is finished.
 */
function answerUnfinished(db: Database, id: number | null): boolean {
  const run = id === null ? null : getRun(db, id);
  return run?.status === "interrupted" && run.response !== null;
}

/** Why a run cannot be started as confirmed, under the write lock, or null. */
function startRefusal(db: Database, current: RunRow | null, recording: Recording, confirmed: Confirmed): string | null {
  if ((current?.id ?? null) !== confirmed.runId || (current?.status ?? null) !== confirmed.runStatus || latestRunId(db, recording.eventId) !== confirmed.latestId) {
    return "Another attempt started since; check the recording and confirm again";
  }
  if (current?.status === "sending") return "This recording is already being transcribed";
  if (answerUnfinished(db, confirmed.latestId)) return "An answer for this recording arrived since; check the recording and confirm again";
  if (!confirmed.acceptedCharge && possiblyCharged(db, recording.eventId)) return "An earlier attempt may have been charged; check the recording and confirm again";
  if (current?.status !== "done") return null;
  // A further version would hide the one waiting, which was paid for.
  if (newVersionRun(db, current)?.status === "done") return "A new version is waiting to be compared; compare it before making another";
  // No version could be chosen over text written by something else.
  if (!holdsRunText(db, current, recording)) return TEXT_CHANGED;
  return null;
}

/**
 * Inserts a `sending` run: beside a done current run, as a new version, and
 * otherwise as the current run, retiring the failed or interrupted run before
 * it. Nothing is inserted, and RunChanged is thrown, if anything `confirmed`
 * describes has changed since.
 */
export function startRun(
  db: Database,
  recording: Recording,
  audioSha256: string,
  settings: ScribeSettings,
  preparation: Preparation,
  credits: number,
  confirmed: Confirmed,
): number {
  return db.transaction(() => {
    const current = currentRun(db, recording.eventId);
    const refused = startRefusal(db, current, recording, confirmed);
    if (refused) throw new RunChanged(refused);
    const beside = current?.status === "done";
    if (!beside) {
      db.prepare(
        "UPDATE call_transcripts SET is_current = 0 WHERE event_id = ? AND is_current = 1 AND status IN ('failed', 'interrupted')",
      ).run(recording.eventId);
    }
    const inserted = db
      .prepare(
        `INSERT INTO call_transcripts (event_id, audio_sha256, engine, settings, preparation, status, credits_estimate, requested_at, is_current)
         VALUES (?, ?, ?, ?, ?, 'sending', ?, ?, ?)
         ON CONFLICT DO NOTHING RETURNING id`,
      )
      .get(recording.eventId, audioSha256, `elevenlabs/${settings.model_id}`, JSON.stringify(settings), JSON.stringify(preparation), credits, now(), beside ? 0 : 1) as { id: number } | null;
    if (!inserted) throw new RunChanged("This recording is already being transcribed");
    return inserted.id;
  }).immediate();
}

/**
 * Removes a run whose job could not be enqueued, and, when it was current,
 * makes the run it retired current again. Nothing was sent.
 */
export function discardUnsentRun(db: Database, id: number): void {
  const eventId = db.transaction(() => {
    const run = getRun(db, id);
    if (!run || run.status !== "sending" || run.sent_at !== null) return null;
    db.prepare("DELETE FROM call_transcripts WHERE id = ?").run(id);
    // A new version retired nothing, and the run before it may be a failed version.
    if (run.is_current === 1) {
      db.prepare(
        `UPDATE call_transcripts SET is_current = 1
         WHERE id = (SELECT MAX(id) FROM call_transcripts WHERE event_id = ?) AND status IN ('failed', 'interrupted')`,
      ).run(run.event_id);
    }
    return run.event_id;
  }).immediate();
  // The run before may have been answered while this one waited, and is in play again.
  const latest = eventId === null ? null : latestRunId(db, eventId);
  if (latest !== null) finishRun(db, latest);
}

/**
 * Marks the run as being sent. False when it is no longer waiting to be sent,
 * or when it is a version and the event's text is no longer the current
 * run's, so it could never be chosen; it is then failed unsent.
 */
export function claimSend(db: Database, id: number): boolean {
  return db.transaction(() => {
    const run = getRun(db, id);
    if (!run || run.status !== "sending" || run.sent_at !== null) return false;
    if (run.is_current === 0) {
      const current = currentRun(db, run.event_id);
      const recording = readRecordingEvent(db, run.event_id);
      if (!current || !recording || !holdsRunText(db, current, recording)) {
        markUnsent(db, id, `${TEXT_CHANGED}, so nothing was sent`);
        return false;
      }
    }
    return db.prepare("UPDATE call_transcripts SET sent_at = ? WHERE id = ? AND status = 'sending' AND sent_at IS NULL").run(now(), id).changes === 1;
  }).immediate();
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

function googleWords(run: RunRow): GoogleWord[] {
  if (!run.response) throw new Error("Missing Google transcript");
  return JSON.parse(run.response);
}

/** Runs made before automatic detection stored a limit of two. */
export function speakerLimit(run: RunRow): number | null {
  return (JSON.parse(run.settings) as ScribeSettings).num_speakers ?? null;
}

function foldStraySpeakers(run: RunRow, recording: Recording): boolean {
  return recording.source === EVENT_SOURCE && speakerLimit(run) === 2;
}

export function turnSpeakers(run: RunRow): TurnSpeakers | undefined {
  return run.turn_speakers === null ? undefined : JSON.parse(run.turn_speakers);
}

export function speakerRevision(run: RunRow, turns: Turn[]): string {
  return createHash("sha256").update(JSON.stringify([run.id, run.speaker_names, run.turn_speakers, turns])).digest("base64url");
}

export function comparisonWords(run: RunRow, recording: Recording) {
  if (run.engine === GOOGLE_ENGINE) {
    return googleWords(run).map(({ text, start, end }, i) => ({
      isWord: true, text: (i ? " " : "") + text, start: start / 1000, end: end / 1000,
      speakerId: null, label: "", speaker: "",
    }));
  }
  if (!run.response) throw new Error("Missing transcription response");
  return labelledWords(JSON.parse(run.response), speakerNames(run), foldStraySpeakers(run, recording), turnSpeakers(run));
}

/** The run's turns, from its saved response, with `names` (by default the run's own). */
export function runTurns(run: RunRow, recording: Recording, names: SpeakerNames = speakerNames(run), fold = true): Turn[] {
  if (run.response === null) throw new Error(`Transcript run ${run.id} has no response`);
  if (run.engine === GOOGLE_ENGINE) {
    const clock = wallClock(recording.startedAt, recording.timeZone, true);
    return passages(googleWords(run)).map(({ start, text }) => ({
      speakerId: null, label: "", speaker: "", start: start / 1000, time: clock(start / 1000), text,
    }));
  }
  return renderTurns(JSON.parse(run.response) as unknown, recording.startedAt, recording.timeZone, names, fold && foldStraySpeakers(run, recording), turnSpeakers(run));
}

/** Why a transcript edit was refused. The message never includes supplied text. */
export class NamingRefused extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = "NamingRefused";
  }
}

const MAX_NAME_LENGTH = 80;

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
  if (entries.length > MAX_SCRIBE_SPEAKERS) throw new NamingRefused("Too many names", 400);
  const names: SpeakerNames = Object.create(null);
  for (const [id, value] of entries) names[id] = clean(value);
  return names;
}

function sameNames(a: SpeakerNames, b: SpeakerNames): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && b[key] === a[key]);
}

function turnRange(turns: Turn[], input: unknown) {
  const edit = input as { from?: unknown; through?: unknown; target?: unknown } | null;
  const from = edit?.from;
  const through = edit?.through;
  if (typeof from !== "number" || typeof through !== "number" || !Number.isInteger(from) || !Number.isInteger(through)
      || from < 0 || through < from || through >= turns.length) throw new NamingRefused("Invalid turn range", 400);
  const source = turns[from]?.speakerId;
  if (source == null || turns[through]?.speakerId !== source) throw new NamingRefused("Choose turns by the same speaker", 400);
  return { from, through, source, target: edit?.target };
}

function targetSpeaker(input: unknown, ids: Set<string>, names: SpeakerNames) {
  if (input === null) return null;
  const target = input as { id?: unknown; name?: unknown } | undefined;
  if (typeof target?.id === "string" && ids.has(target.id) && target.name === undefined) return target.id;
  if (target?.name === undefined || target.id !== undefined) throw new NamingRefused("Choose an existing speaker or enter a name", 400);
  const id = randomUUID();
  names[id] = cleanName(target.name);
  return id;
}

/** A range is inclusive, and only turns still attributed to the first speaker move. */
function reassign(edits: TurnSpeakers, turns: Turn[], names: SpeakerNames, input: unknown) {
  const { from, through, source, target } = turnRange(turns, input);
  const ids = new Set([...edits.detected, ...Object.values(edits.byTurn)]);
  const id = targetSpeaker(target, ids, names);
  for (let i = from; i <= through; i++) {
    const turn = turns[i];
    if (turn?.speakerId !== source) continue;
    if (id === null || id === (turn.originalSpeakerId ?? source)) delete edits.byTurn[i];
    else edits.byTurn[i] = id;
  }
  const remaining = new Set([...edits.detected, ...Object.values(edits.byTurn)]);
  if (remaining.size > MAX_SCRIBE_SPEAKERS && remaining.size > ids.size) throw new NamingRefused("Too many speakers", 400);
  for (const key of ids) if (!remaining.has(key)) delete names[key];
}

const MAX_CORRECTION_BATCHES = 500;

function readCorrection(input: unknown): TranscriptCorrection {
  const bad = () => new NamingRefused("Choose words to replace and enter a different spelling", 400);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad();
  if ("undo" in input) {
    if (input.undo !== true || Object.keys(input).length !== 1) throw bad();
    return { undo: true };
  }
  const { find, replace, matches } = input as Record<string, unknown>;
  if (Object.keys(input).length !== 3 || !validCorrectionText(find) || !validCorrectionText(replace) || find === replace
      || !Array.isArray(matches) || !matches.length || !matches.every(Number.isSafeInteger)
      || new Set(matches).size !== matches.length) throw bad();
  return { find, replace, matches };
}

function correctWords(edits: TurnSpeakers, turns: Turn[], correction: TranscriptCorrection) {
  if ("undo" in correction) {
    if (!edits.batches?.pop()) throw new NamingRefused("No word corrections to undo", 409);
    if (!edits.batches.length) delete edits.batches;
    return;
  }
  const { find, replace, matches } = correction;
  if (edits.batches && edits.batches.length >= MAX_CORRECTION_BATCHES) {
    throw new NamingRefused(`This transcript has reached the limit of ${MAX_CORRECTION_BATCHES} word corrections`, 400);
  }
  const found = transcriptMatches(turns, find);
  const startsByTurn: Record<number, number[]> = {};
  for (const index of matches.sort((a, b) => a - b)) {
    const match = found[index];
    if (!match) throw new NamingRefused("Choose a match in this transcript", 400);
    (startsByTurn[match.turn] ??= []).push(match.start);
  }
  const batches = edits.batches ??= [];
  batches.push({ find, replace, startsByTurn });
  // Bound replay work even if a short word is repeatedly expanded across the whole call.
  const inserted = batches.reduce((sum, batch) => sum + batch.replace.length
    * Object.values(batch.startsByTurn).reduce((count, starts) => count + starts.length, 0), 0);
  if (inserted > 1_000_000) throw new NamingRefused("Too many words replaced in this transcript", 400);
}

function changeTurns(run: RunRow, before: Turn[], names: SpeakerNames, edit: unknown, correction: unknown) {
  const edits: TurnSpeakers = turnSpeakers(run) ?? {
    detected: [...new Set(before.flatMap(turn => turn.speakerId === null ? [] : [turn.speakerId]))],
    boundaries: turnBoundaries(before), byTurn: {},
  };
  if (correction !== undefined) correctWords(edits, before, readCorrection(correction));
  else reassign(edits, before, names, edit);
  return edits.batches || Object.keys(edits.byTurn).length ? JSON.stringify(edits) : null;
}

function validateSpeakers(turns: Turn[], names: SpeakerNames) {
  const speakers = new Set(turns.flatMap(turn => [turn.speakerId, turn.originalSpeakerId]));
  for (const id of Object.keys(names)) {
    if (!speakers.has(id)) throw new NamingRefused("A name was given for a speaker this transcript does not have", 400);
  }
}

function editableRun(db: Database, eventId: number, runId: unknown) {
  const run = currentRun(db, eventId);
  if (!run || run.status !== "done" || run.response === null) throw new NamingRefused("This recording has no finished transcript", 409);
  if (!Number.isSafeInteger(runId)) throw new NamingRefused("Reload the page to edit the transcript", 400);
  if (run.engine === GOOGLE_ENGINE) throw new NamingRefused("Google Recorder has no speaker labels", 400);
  if (run.id !== runId) throw new NamingRefused("Another version of the transcript was chosen in another window. Reload and try again.", 409);
  return run;
}

/** Apply one local edit to the current version and its searchable text under the same write lock. */
export function editTranscript(db: Database, eventId: number, request: {
  names?: unknown; previous?: unknown; runId?: unknown; revision?: unknown; edit?: unknown; correction?: unknown;
}): RunRow {
  const { runId, revision, edit, correction } = request;
  if ([request.names, edit, correction].filter(value => value !== undefined).length !== 1
      || (correction !== undefined && request.previous !== undefined)) throw new NamingRefused("Choose one transcript change at a time", 400);
  const names = request.names !== undefined ? readNames(request.names, cleanName) : null;
  const previous = correction !== undefined ? null : readNames(request.previous, (value) => {
    if (typeof value !== "string") throw new NamingRefused("A speaker's name must be text", 400);
    return value;
  });
  const checkRevision = !names || revision !== undefined;
  return db.transaction(() => {
    const run = editableRun(db, eventId, runId);
    const stored = storedNamesStrict(run);
    if (previous && !sameNames(previous, stored)) throw new NamingRefused("The names were changed in another window; check them and try again", 409);
    const next = names ?? stored;
    const recording = readRecordingEvent(db, eventId);
    if (!recording) throw new NamingRefused("Recording not found", 404);
    let before: Turn[];
    try {
      before = runTurns(run, recording);
    } catch {
      throw new NamingRefused("The transcript could not be read", 409);
    }
    if (!names && recording.source !== EVENT_SOURCE) throw new NamingRefused("Only phone calls support turn corrections", 400);
    if ((checkRevision || run.turn_speakers !== null) && revision !== speakerRevision(run, before)) {
      throw new NamingRefused("The transcript changed. Reopen the editor and try again.", 409);
    }
    if (!holdsRunText(db, run, recording)) {
      throw new NamingRefused("The recording's text has changed since it was transcribed, so it was left as it was", 409);
    }
    const updated = { ...run };
    if (names) validateSpeakers(before, names);
    else updated.turn_speakers = changeTurns(run, before, next, edit, correction);
    const after = renderContent(runTurns(updated, recording, next));
    if (correction === undefined) updated.speaker_names = Object.keys(next).length > 0 ? JSON.stringify(next) : null;
    db.prepare("UPDATE call_transcripts SET speaker_names = ?, turn_speakers = ? WHERE id = ?")
      .run(updated.speaker_names, updated.turn_speakers, run.id);
    db.prepare("UPDATE events SET content = ? WHERE id = ? AND source = ?").run(after, eventId, recording.source);
    return getRun(db, run.id) as RunRow;
  }).immediate();
}

/**
 * Whether the event's text is still what `run` rendered, so rewriting it
 * loses nothing written by anything else. Text written before stray speakers
 * were folded is still the run's own.
 */
export function holdsRunText(db: Database, run: RunRow, recording: Recording): boolean {
  const event = db.prepare("SELECT content FROM events WHERE id = ? AND source = ?").get(run.event_id, recording.source) as { content: string | null } | null;
  if (typeof event?.content !== "string") return false;
  try {
    if (run.engine === GOOGLE_ENGINE) return event.content === googleText(googleWords(run));
    return event.content === renderContent(runTurns(run, recording)) || (run.turn_speakers === null && event.content === renderContent(runTurns(run, recording, undefined, false)));
  } catch {
    return false;
  }
}

/** Why choosing a version was refused. The message is fixed text. */
export const TEXT_CHANGED = "The recording's text has changed since it was transcribed";

export class ChoiceRefused extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
    this.name = "ChoiceRefused";
  }
}

/** The event's text once `run` is chosen, named with `names` when given; refuses names for speakers it lacks. */
function chosenContent(run: RunRow, recording: Recording, names: SpeakerNames | null): string {
  let turns: Turn[];
  try {
    turns = runTurns(run, recording, names ?? undefined);
  } catch {
    throw new ChoiceRefused("That version of the transcript could not be read", 409);
  }
  if (names) {
    const speakers = new Set(runTurns(run, recording, {}).map((turn) => turn.speakerId));
    if (Object.keys(names).some((id) => !speakers.has(id))) throw new NamingRefused("A name was given for a speaker this transcript does not have", 400);
  }
  if (run.engine === GOOGLE_ENGINE) return googleText(googleWords(run));
  return renderContent(turns);
}

/**
 * Makes `runId` the recording's transcript and re-renders the event's text
 * from its saved response, with its own speaker names or, for a run not yet
 * named, `namesInput` (by speaker id, as `editTranscript` takes them), which
 * were suggested from the current run's names as `namesFromInput`: refused if
 * those have changed since, so a corrected name is never put back. Sends
 * nothing.
 * Choosing the current run keeps it, and sets aside the new version offered
 * beside it. `expectedCurrentId` and `expectedNew` are the current run and
 * the new version (or null) the owner saw, with its state, so dismissing a
 * failure never sets aside a version that finished meanwhile: refused if
 * either has changed since, or if the event's text is no longer the current
 * run's. The run replaced stays, to be chosen again.
 */
export function chooseRun(
  db: Database,
  eventId: number,
  runId: number,
  expectedCurrentId: number,
  expectedNew: { id: number; status: string } | null,
  namesInput?: unknown,
  namesFromInput?: unknown,
): RunRow {
  const names = namesInput === undefined ? null : readNames(namesInput, cleanName);
  const namesFrom = names === null ? null : readNames(namesFromInput, (value) => {
    if (typeof value !== "string") throw new NamingRefused("A speaker's name must be text", 400);
    return value;
  });
  return db.transaction(() => {
    const current = currentRun(db, eventId);
    if (!current || current.status !== "done") throw new ChoiceRefused("This recording has no finished transcript", 409);
    const offered = newVersionRun(db, current);
    const seen = offered === null ? expectedNew === null : offered.id === expectedNew?.id && offered.status === expectedNew.status;
    if (current.id !== expectedCurrentId || !seen) {
      throw new ChoiceRefused("The transcript was changed in another window; compare again", 409);
    }
    if (db.prepare("SELECT 1 FROM call_transcripts WHERE event_id = ? AND status = 'sending'").get(eventId) !== null) {
      throw new ChoiceRefused("A new version is being made; choose once it is ready", 409);
    }
    if (runId === current.id) {
      if (offered) db.prepare("UPDATE call_transcripts SET dismissed_at = ? WHERE id = ?").run(now(), offered.id);
      return getRun(db, current.id) as RunRow;
    }
    const chosen = getRun(db, runId);
    if (!chosen || chosen.event_id !== eventId || chosen.status !== "done" || chosen.response === null) {
      throw new ChoiceRefused("That version of the transcript is not available", 404);
    }
    const recording = readRecordingEvent(db, eventId);
    if (!recording) throw new ChoiceRefused("Recording not found", 404);
    if (!holdsRunText(db, current, recording)) {
      throw new ChoiceRefused(`${TEXT_CHANGED}, so it was left as it was`, 409);
    }
    const naming = namesForChoice(chosen, current, names, namesFrom);
    const content = chosenContent(chosen, recording, naming);
    db.prepare("UPDATE call_transcripts SET is_current = 0, replaced_at = ? WHERE id = ?").run(now(), current.id);
    db.prepare("UPDATE call_transcripts SET is_current = 1 WHERE id = ?").run(chosen.id);
    if (naming) db.prepare("UPDATE call_transcripts SET speaker_names = ? WHERE id = ?").run(JSON.stringify(naming), chosen.id);
    db.prepare("UPDATE events SET content = ? WHERE id = ? AND source = ?").run(content, eventId, recording.source);
    return getRun(db, chosen.id) as RunRow;
  }).immediate();
}

/**
 * The names to store on the chosen run, or null for none: refused if it was
 * named meanwhile, or if the current names they came from have changed.
 */
function namesForChoice(chosen: RunRow, current: RunRow, names: SpeakerNames | null, namesFrom: SpeakerNames | null): SpeakerNames | null {
  if (names === null || Object.keys(names).length === 0) return null;
  if (current.turn_speakers !== null || chosen.turn_speakers !== null) throw new ChoiceRefused("Speaker assignments changed. Compare again.", 409);
  if (chosen.speaker_names !== null) throw new ChoiceRefused("That version was named in another window; compare again", 409);
  if (!sameNames(namesFrom ?? {}, storedNamesStrict(current))) throw new ChoiceRefused("The names were changed in another window; compare again", 409);
  return names;
}

class EventHasText extends Error {}

/**
 * Writes the transcript to the event and marks the run done, in one
 * transaction; a new version is marked done and leaves the event alone. A run
 * settled as interrupted whose response arrived after all is finished too. A
 * response that cannot be read, or an event that gained text meanwhile, fails
 * the run and leaves the event as it was; the response stays.
 */
export function finishRun(db: Database, id: number): void {
  const run = getRun(db, id);
  if (!run || run.response === null || (run.status !== "sending" && run.status !== "interrupted")) return;
  // Only a version is finished besides the current run: the newest run, beside a done transcript.
  // A retired attempt stays as it was, its response kept, still saying it may have been charged.
  if (run.is_current !== 1 && (latestRunId(db, run.event_id) !== id || currentRun(db, run.event_id)?.status !== "done")) return;
  const recording = readRecordingEvent(db, run.event_id);
  let content: string;
  try {
    if (!recording) throw new Error("The recording is gone");
    content = renderContent(runTurns(run, recording));
  } catch {
    failWithResponse(db, id, "Transcribed, but the transcript could not be read; the response is kept");
    return;
  }
  if (run.is_current !== 1) {
    // Checked again in the write. A version dismissed as failed is offered again.
    db.prepare(
      `UPDATE call_transcripts SET status = 'done', error = NULL, finished_at = ?, dismissed_at = NULL
       WHERE id = ? AND is_current = 0 AND status IN ('sending', 'interrupted') AND response IS NOT NULL
         AND id = (SELECT MAX(id) FROM call_transcripts WHERE event_id = ?)
         AND EXISTS (SELECT 1 FROM call_transcripts WHERE event_id = ? AND is_current = 1 AND status = 'done')`,
    ).run(now(), id, run.event_id, run.event_id);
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
        .run(content, run.event_id, recording.source);
      if (written.changes !== 1) throw new EventHasText();
    }).immediate();
  } catch (error) {
    if (!(error instanceof EventHasText)) throw error;
    failWithResponse(db, id, "Transcribed, but the recording already had text, so it was left as it was; the response is kept");
  }
}

/** Fails a run whose response could not be used, unless it was retired meanwhile: that one still says it may have been charged. */
function failWithResponse(db: Database, id: number, error: string): void {
  db.prepare(
    `UPDATE call_transcripts SET status = 'failed', error = ?, finished_at = ?
     WHERE id = ? AND status IN ('sending', 'interrupted')
       AND (is_current = 1 OR (id = (SELECT MAX(id) FROM call_transcripts AS later WHERE later.event_id = call_transcripts.event_id)
         AND EXISTS (SELECT 1 FROM call_transcripts AS kept WHERE kept.event_id = call_transcripts.event_id AND kept.is_current = 1 AND kept.status = 'done')))`,
  ).run(error, now(), id);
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

export function originalStoragePath(db: Database, eventId: number, sha256: string): string | null {
  const row = db
    .prepare(
      `SELECT storage_path FROM attachments
       WHERE event_id = ? AND status = 'stored' AND (mime_type LIKE 'audio/amr%' OR (source = ? AND mime_type = 'audio/mp4')) AND content_hash = ?
       ORDER BY id LIMIT 1`,
    )
    .get(eventId, pixelRecorderMeta.id, sha256) as { storage_path: string } | null;
  return row?.storage_path ?? null;
}
