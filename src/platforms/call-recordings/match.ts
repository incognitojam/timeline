/**
 * Which Timeline call events a recording overlaps in time, from any source:
 * the phone call log, Facebook, Skype and Discord calls, and so on.
 *
 * A recording without a number takes its caller from the one call it
 * overlaps, so the overlap rule here decides who it was with. The window
 * allows for the recorder's start precision and for ringing: the call log
 * starts a call when it is dialled, the recorder when it connects.
 */
import type { Database } from "bun:sqlite";
import type { TimelineEvent } from "../../db/schema";
import { DECLARED_SOURCES } from "../../shared/sources";
import { getDiscordCallDetails } from "../discord/shared/call";
import { phoneMeta } from "../phone/meta";
import { callRecordingsMeta } from "./meta";
import { isCallEventType } from "./shared/calls";

const RECORDING_SOURCE = callRecordingsMeta.sources[0].id;
/** The phone's call log, kept by the same clock as the recorder on that phone. */
const CALL_LOG_SOURCE = phoneMeta.sources[0].id;
/** How long a call may ring before it connects and the recorder starts. */
export const RING_SLACK_MS = 60_000;
/**
 * How long after an outgoing call is dialled the recorder may start. A guess
 * of a few seconds: no recording of an unanswered call has been timed yet.
 */
export const DIAL_LEAD_MS = 10_000;
/** The furthest a call's start may sit before its recording's (a recorder started late into a call). */
export const MAX_LEAD_MS = 6 * 60 * 60 * 1000;
/**
 * Stored timestamps are ISO strings that may carry any UTC offset, so the
 * indexed text range is widened by the largest one; overlap is then checked
 * on parsed instants.
 */
export const MAX_OFFSET_MS = 14 * 60 * 60 * 1000;

/** `isCallEventType` as SQL on `events.type`, so ordinary messages are never loaded. */
export function callTypeClause(alias = ""): string {
  return `(${alias}type LIKE 'call:%' OR ${alias}type LIKE '%:call')`;
}

/** Sources that declare call event types; only their events can be calls. */
export const CALL_SOURCES: readonly string[] = DECLARED_SOURCES.filter((source) =>
  (source.eventTypes ?? []).some(isCallEventType),
).map((source) => source.id);

/** A recording's time, padded by what the recorder may have missed at either end. */
export interface RecordingSpan {
  start: number;
  end: number;
  pad: number;
  /** How far the start may be from the real start, in milliseconds. */
  precision: number;
}

export function recordingSpan(start: string, end: string | null, precisionS: number): RecordingSpan | null {
  const startMs = Date.parse(start);
  if (Number.isNaN(startMs)) return null;
  const endMs = end ? Date.parse(end) : startMs;
  const precision = precisionS * 1000;
  return { start: startMs, end: Number.isNaN(endMs) ? startMs : endMs, pad: precision + RING_SLACK_MS, precision };
}

/** Text bounds on `timestamp` that hold every call that could overlap the span. */
export function candidateRange(span: RecordingSpan): [string, string] {
  return [
    new Date(span.start - span.pad - MAX_LEAD_MS - MAX_OFFSET_MS).toISOString(),
    new Date(span.end + span.pad + MAX_OFFSET_MS).toISOString(),
  ];
}

/**
 * When a call ran, or null for one that never connected. Discord keeps its
 * call's length and who joined in raw_data rather than the duration column.
 */
function callInterval(call: TimelineEvent): [number, number] | null {
  const start = Date.parse(String(call.timestamp));
  if (Number.isNaN(start) || call.duration_ms === 0) return null;
  const discord = getDiscordCallDetails(call);
  if (discord?.participation === "missed") return null;
  const durationMs = call.duration_ms ?? discord?.durationMs ?? 0;
  const end = call.end_timestamp ? Date.parse(String(call.end_timestamp)) : start + durationMs;
  return [start, Number.isNaN(end) ? start : end];
}

export interface OverlappingCall {
  call: TimelineEvent;
  /** How far the call's start is from the recording's. */
  gap: number;
  /**
   * For a call in the phone's call log, whether it lies wholly before or after
   * the recording, reaching it only through the allowances.
   */
  outside?: boolean;
  /**
   * For a call in the phone's call log, whether it overlaps the recording by
   * more than the allowances and for most of its length, so surely is a call
   * the recording recorded. Other sources' clocks may differ from the phone's
   * by more than that; a short overlap can come from a recording whose file
   * name was read in another time zone, an hour or more out.
   */
  certain?: boolean;
}

/** The connected call events among `events` that overlap the span. */
export function overlappingCalls(events: readonly TimelineEvent[], span: RecordingSpan): OverlappingCall[] {
  return events.flatMap((call) => {
    if (call.source === RECORDING_SOURCE || !isCallEventType(call.type)) return [];
    const interval = callInterval(call);
    if (!interval || interval[0] > span.end + span.pad || interval[1] < span.start - span.pad) return [];
    const gap = Math.abs(interval[0] - span.start);
    if (call.source !== CALL_LOG_SOURCE) return [{ call, gap }];
    const overlap = Math.min(interval[1], span.end) - Math.max(interval[0], span.start);
    return [{ call, gap, outside: overlap < 0, certain: overlap > span.pad && overlap * 2 > span.end - span.start }];
  });
}

/**
 * Of the calls given to one numbered recording, all of them, unless one
 * surely is its call: then not those wholly before or after it, such as a
 * redial or a call back that only the allowances reach. For use after each
 * call has gone to its nearest recording, so it only drops a call from a
 * recording given several.
 */
export function recordedCalls<T extends OverlappingCall>(matches: readonly T[]): T[] {
  return matches.some((match) => match.certain) ? matches.filter((match) => !match.outside) : [...matches];
}

/**
 * The unanswered outgoing call a recording no longer than a call can ring
 * recorded: the call log gives such a call no length, but the recorder runs
 * while it rings. Of the attempts dialled just before the recording started,
 * the latest; null when there is none or the recording is too long.
 *
 * Only for a recording whose number is known, among calls with that number:
 * by time alone, an unanswered attempt can't be told from the call that
 * followed it, which may not be in the call log yet.
 */
export function unansweredCallFor(callerCalls: readonly TimelineEvent[], span: RecordingSpan): OverlappingCall | null {
  // The length comes from the audio, so the start's precision doesn't widen it.
  if (span.end - span.start > RING_SLACK_MS) return null;
  const attempts = callerCalls.flatMap((call) => {
    if (call.duration_ms !== 0 || call.type !== "call:outgoing") return [];
    const dialled = Date.parse(String(call.timestamp));
    const early = span.start - dialled;
    // Never dialled after the recording ended: that redial is the next recording's.
    const inWindow = early >= -span.precision && early <= DIAL_LEAD_MS + span.precision && dialled <= span.end;
    return inWindow ? [{ call, early }] : [];
  });
  // Dialled before the recording started first, then nearest.
  attempts.sort((a, b) => Number(a.early < 0) - Number(b.early < 0) || Math.abs(a.early) - Math.abs(b.early));
  const [attempt] = attempts;
  return attempt ? { call: attempt.call, gap: Math.abs(attempt.early) } : null;
}

/** The query for call events from any source that could overlap the span; filter its rows with `overlappingCalls`. */
export function callsDuringQuery(span: RecordingSpan): { sql: string; params: string[] } {
  const [from, to] = candidateRange(span);
  return {
    sql: `SELECT * FROM events WHERE source IN (${CALL_SOURCES.map(() => "?").join(", ")})
          AND timestamp >= ? AND timestamp <= ? AND ${callTypeClause()}`,
    params: [...CALL_SOURCES, from, to],
  };
}

/** Every connected call event from any source that overlaps the span. */
export function callsDuring(db: Database, span: RecordingSpan): OverlappingCall[] {
  const { sql, params } = callsDuringQuery(span);
  return overlappingCalls(db.prepare(sql).all(...params) as TimelineEvent[], span);
}
