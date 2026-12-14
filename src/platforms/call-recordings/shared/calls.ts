/** Call events from any source: `call:*` (phone, Skype logs) and `…:call` messages (Facebook, Skype, Discord). */
export function isCallEventType(type: string): boolean {
  return type.startsWith("call:") || type.endsWith(":call");
}

/** How long a call may ring before it connects and the recorder starts. */
export const RING_SLACK_MS = 60_000;
/** The furthest a call's start may sit before its recording's (a recorder started late into a call). */
export const MAX_LEAD_MS = 6 * 60 * 60 * 1000;
/**
 * Stored timestamps are ISO strings that may carry any UTC offset, so the
 * indexed text range is widened by the largest one; overlap is then checked
 * on parsed instants.
 */
export const MAX_OFFSET_MS = 14 * 60 * 60 * 1000;

export function callTypeClause(alias = ""): string {
  return `(${alias}type GLOB 'call:*' OR ${alias}type GLOB '*:call')`;
}
