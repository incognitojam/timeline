/**
 * Links each recording to the call it recorded, wherever that call came from:
 * the phone call log, a Facebook or Skype call, a Discord call, and so on.
 *
 * Links are resolved when read, never stored: the phone call log is imported
 * by hand and often lands after its recordings. Reading them fresh picks that
 * up without re-linking anything on sync.
 *
 * A recording with a number links to overlapping calls involving the same
 * person (the same identifier, or any identity of the same contact), or
 * when there are none, to the unanswered call it recorded. One
 * without a number links only while exactly one call overlaps it, even if
 * that call arrived later; see `match.ts` for the overlap rule.
 */
import { buildHiddenEventClause } from "../../db/events";
import type { QueryExecutor } from "../../db/pool";
import type { TimelineEvent } from "../../db/schema";
import { callsDuringQuery, callTypeClause, candidateRange, type OverlappingCall, overlappingCalls, type RecordingSpan, recordedCalls, recordingSpan, unansweredCallFor } from "./match";
import { nearClockChange } from "./filename";
import { EVENT_SOURCE } from "./parser";
import { MAX_LEAD_MS, MAX_OFFSET_MS, RING_SLACK_MS, isCallEventType } from "./shared/calls";
import { readRecording } from "./shared/recording";

type RecordingEvent = Pick<TimelineEvent, "id" | "timestamp" | "end_timestamp" | "people" | "raw_data">;

interface Candidate extends OverlappingCall {
  recordingId: number;
  /** A no-number recording's one call: kept whatever else is nearer. */
  sole: boolean;
}

/** The identifier itself plus every identity of the contact it is linked to. */
async function samePerson(db: QueryExecutor, identifier: string): Promise<string[]> {
  const colon = identifier.indexOf(":");
  const rows = await db.query<{ identifier: string }>(
    `SELECT platform || ':' || platform_id AS identifier FROM identities
     WHERE contact_id = (
       SELECT contact_id FROM identities WHERE platform = ? AND platform_id = ? AND contact_id IS NOT NULL
     )`,
    identifier.slice(0, colon),
    identifier.slice(colon + 1),
  );
  return [...new Set([identifier, ...rows.map((row) => row.identifier)])];
}

/**
 * Calls involving a numbered recording's caller that overlap it, or for a
 * phone recording with none, the unanswered attempt it recorded. Calls that
 * `hidden` excludes stay out.
 */
async function callsWithCaller(db: QueryExecutor, caller: string, app: string, span: RecordingSpan, people: Map<string, string[]>, hidden: string): Promise<OverlappingCall[]> {
  let identifiers = people.get(caller);
  if (!identifiers) {
    identifiers = await samePerson(db, caller);
    people.set(caller, identifiers);
  }
  const [from, to] = candidateRange(span);
  const calls = await db.query<TimelineEvent>(
    `SELECT DISTINCT e.* FROM event_people ep JOIN events e ON e.id = ep.event_id
     WHERE ep.person IN (${identifiers.map(() => "?").join(", ")})
       AND ep.timestamp >= ? AND ep.timestamp <= ? AND ep.source != ? AND ${callTypeClause("e.")} ${hidden}`,
    ...identifiers,
    from,
    to,
    EVENT_SOURCE,
  );
  const connected = overlappingCalls(calls, span);
  // An unanswered attempt must have dialled the recording's own number, not another of the
  // contact's; the call log stores an outgoing call's people as [sender, recipient].
  const toNumber = calls.filter((call) => (JSON.parse(call.people ?? "[]") as string[])[1] === caller);
  const unanswered = connected.length === 0 && app === "phone" ? unansweredCallFor(toNumber, span) : null;
  return unanswered ? [unanswered] : connected;
}

/** The one call a recording without a number overlaps, unless `hidden` excludes it; none if several. */
async function soleCall(db: QueryExecutor, span: RecordingSpan, hidden: string): Promise<OverlappingCall[]> {
  const { sql, params } = callsDuringQuery(span);
  const matches = overlappingCalls(await db.query<TimelineEvent>(sql, ...params), span);
  const [match] = matches;
  if (!match || matches.length !== 1) return [];
  const visible = await db.get<{ id: number }>(`SELECT e.id FROM events e WHERE e.id = ? ${hidden}`, match.call.id);
  return visible ? [match] : [];
}

async function candidatesFor(db: QueryExecutor, recording: RecordingEvent, people: Map<string, string[]>, hidden: string): Promise<Candidate[]> {
  const record = readRecording(recording.raw_data);
  if (!record) return [];
  const span = recordingSpan(String(recording.timestamp), recording.end_timestamp ? String(recording.end_timestamp) : null, record.start_precision_s, record.app);
  if (!span) return [];
  const caller = record.number ? (JSON.parse(recording.people ?? "[]") as string[])[0] : undefined;
  const calls = caller ? await callsWithCaller(db, caller, record.app, span, people, hidden) : await soleCall(db, span, hidden);
  // Near a clock change, or in a time zone this runtime doesn't know, the start
  // read from the file name may be an hour out, so no call is sure.
  const unsure = calls.some((match) => match.certain) && !isClear(span.start, record.time_zone);
  return calls.map((match) => ({ ...match, recordingId: recording.id, sole: !caller, ...(unsure ? { certain: false } : {}) }));
}

function isClear(start: number, timeZone: string): boolean {
  try {
    return !nearClockChange(start, timeZone);
  } catch {
    return false;
  }
}

interface Lookup {
  people: Map<string, string[]>;
  /** Leaves out calls with a hidden contact, unless they show. */
  hidden: string;
  /** Leaves them out always, so a call can drop another only where the day view would see it too. */
  dayHidden: string;
}

/**
 * The calls a numbered recording keeps of those it was given: `recordedCalls`,
 * as long as a call that surely is its own is visible on the day view and no
 * other numbered recording that started as near could take it. Otherwise,
 * that call may be the other recording's, which this lookup wasn't given, so
 * all of them.
 */
async function keptCalls(db: QueryExecutor, recordingId: number, calls: Candidate[], lookup: Lookup): Promise<Candidate[]> {
  const pruned = recordedCalls(calls);
  if (pruned.length === calls.length) return calls;
  for (const { call, certain, gap } of pruned) {
    if (!certain || !(await db.get(`SELECT e.id FROM events e WHERE e.id = ? ${lookup.dayHidden}`, call.id))) continue;
    // The importer stores recording starts as UTC ISO strings, so a text range finds them.
    const start = Date.parse(String(call.timestamp));
    const rivals = await db.query<RecordingEvent>(
      "SELECT id, timestamp, end_timestamp, people, raw_data FROM events WHERE source = ? AND id != ? AND timestamp >= ? AND timestamp <= ?",
      EVENT_SOURCE,
      recordingId,
      new Date(start - gap).toISOString(),
      new Date(start + gap).toISOString(),
    );
    let rivalled = false;
    for (const rival of rivals) {
      const taken = await candidatesFor(db, rival, lookup.people, lookup.hidden);
      if (taken.some((candidate) => !candidate.sole && candidate.call.id === call.id && candidate.gap <= gap)) rivalled = true;
    }
    if (!rivalled) return pruned;
  }
  return calls;
}

/**
 * The call events each recording recorded, keyed by recording event id.
 * Recordings with no matching call are left out. A recording without a number
 * keeps its sole overlapping call. Otherwise a call goes to the numbered
 * recording that started nearest to it, so back-to-back calls with one person
 * pair up; two recordings of one call can therefore both show it. Of the
 * calls a numbered recording is given, `keptCalls` drops the next or
 * previous call when another surely is its own, so it doesn't show that call
 * while the call's own recording hasn't arrived. Calls with
 * a hidden contact stay out unless `showHidden`, for a conversation opened directly.
 */
export async function findCallLinks(db: QueryExecutor, recordings: readonly RecordingEvent[], showHidden = false): Promise<Map<number, TimelineEvent[]>> {
  if (!recordings.length) return new Map();
  const dayHidden = await buildHiddenEventClause(db, "e");
  const lookup: Lookup = { people: new Map(), hidden: showHidden ? "" : dayHidden, dayHidden };
  const candidates: Candidate[] = [];
  for (const recording of recordings) candidates.push(...(await candidatesFor(db, recording, lookup.people, lookup.hidden)));

  const nearest = new Map<number, Candidate>();
  for (const candidate of candidates) {
    if (candidate.sole) continue;
    const current = nearest.get(candidate.call.id);
    if (!current || candidate.gap < current.gap) nearest.set(candidate.call.id, candidate);
  }
  const given = new Map<number, Candidate[]>();
  for (const candidate of nearest.values()) given.set(candidate.recordingId, [...(given.get(candidate.recordingId) ?? []), candidate]);
  const kept: Candidate[] = [];
  for (const [recordingId, calls] of given) kept.push(...(await keptCalls(db, recordingId, calls, lookup)));
  const links = new Map<number, TimelineEvent[]>();
  for (const { call, recordingId } of [...candidates.filter((candidate) => candidate.sole), ...kept]) {
    const linked = links.get(recordingId) ?? [];
    if (linked.length === 0) links.set(recordingId, linked);
    linked.push(call);
  }
  for (const linked of links.values()) linked.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  return links;
}

async function recordingsForCalls(db: QueryExecutor, calls: TimelineEvent[], hidden: string): Promise<TimelineEvent[]> {
  const starts = calls.map((call) => Date.parse(String(call.timestamp))).filter((ms) => !Number.isNaN(ms));
  if (starts.length === 0) return [];
  // Only recordings `findCallLinks` could link to one of these calls: started at
  // most MAX_LEAD_MS after it and not ended before it, give or take the ringing
  // slack, start precision and stored UTC offsets.
  const slack = RING_SLACK_MS + MAX_OFFSET_MS + 60_000;
  // Merge overlapping windows so a busy day doesn't build one SQL clause per call.
  const windows: [number, number][] = [];
  for (const start of starts.sort((a, b) => a - b)) {
    const end = start + MAX_LEAD_MS + slack;
    const previous = windows.at(-1);
    if (previous && previous[0] >= start - slack) previous[0] = end;
    else windows.push([end, start - slack]);
  }
  return db.query<TimelineEvent>(
    `SELECT * FROM events e WHERE source = ? ${hidden}
       AND (${windows.map(() => "(timestamp <= ? AND COALESCE(end_timestamp, timestamp) >= ?)").join(" OR ")})`,
    EVENT_SOURCE,
    ...windows.flat().map(ms => new Date(ms).toISOString()),
  );
}

/** Include late audio on the call's day without changing the day's event list or counts. */
export async function findDayCallLinks(db: QueryExecutor, events: readonly TimelineEvent[]) {
  const calls = events.filter(event => isCallEventType(event.type));
  const today = events.filter(event => event.source === EVENT_SOURCE);
  const nearby = calls.length ? await recordingsForCalls(db, calls, await buildHiddenEventClause(db, "e")) : [];
  const candidates = new Map([...nearby, ...today].map(event => [event.id, event]));
  const links = await findCallLinks(db, [...candidates.values()]);
  const callLinks: Record<number, TimelineEvent[]> = {};
  const callRecordings: Record<number, TimelineEvent[]> = {};
  const callIds = new Set(calls.map(call => call.id));
  for (const recording of today) {
    const linked = links.get(recording.id);
    if (linked) callLinks[recording.id] = linked;
  }
  for (const recording of candidates.values()) {
    const linked = links.get(recording.id);
    if (linked?.length !== 1 || !callIds.has(linked[0].id)) continue;
    const [call] = linked;
    // Ringing slack can link a later callback for navigation. Don't present
    // audio that had already ended as a recording of that callback.
    const metadata = readRecording(recording.raw_data);
    if (!metadata || !recording.end_timestamp || !call.timestamp) continue;
    const latest = Date.parse(String(recording.end_timestamp)) + metadata.start_precision_s * 1000;
    if (Date.parse(String(call.timestamp)) > latest) continue;
    (callRecordings[call.id] ??= []).push(recording);
  }
  return { callLinks, callRecordings };
}

/**
 * The recordings of each of `events` that is a call, keyed by call event id:
 * the same links as `findCallLinks`, read from the call's side. A
 * conversation is opened directly, so hidden contacts' recordings show, as
 * its messages do.
 */
export async function findCallRecordings(db: QueryExecutor, events: readonly TimelineEvent[]): Promise<Map<number, TimelineEvent[]>> {
  const calls = events.filter((event) => isCallEventType(event.type));
  const recordings = await recordingsForCalls(db, calls, "");
  const callIds = new Set(calls.map((call) => call.id));
  const recordingsById = new Map(recordings.map((recording) => [recording.id, recording]));
  const byCall = new Map<number, TimelineEvent[]>();
  for (const [recordingId, linked] of await findCallLinks(db, recordings, true)) {
    const recording = recordingsById.get(recordingId);
    if (!recording) continue;
    for (const call of linked) {
      if (!callIds.has(call.id)) continue;
      const list = byCall.get(call.id) ?? [];
      if (list.length === 0) byCall.set(call.id, list);
      list.push(recording);
    }
  }
  return byCall;
}
