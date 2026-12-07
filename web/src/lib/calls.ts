import { isCallEventType } from "@platforms/call-recordings/shared/calls";
import { getMessageCallInfo } from "./conversation";
import { formatShortDuration } from "./format";
import type { TimelineEvent } from "./types";

const KINDS: Readonly<Record<string, string>> = {
  incoming: "Incoming call",
  outgoing: "Outgoing call",
  missed: "Missed call",
  rejected: "Rejected call",
  blocked: "Blocked call",
  voicemail: "Voicemail",
};

/**
 * What a call event was: "Incoming call • 5m", "Outgoing call • no answer",
 * "Missed call", or for a message-style call such as `message:dm:call`,
 * "Call • 12m" or "Missed call". Null for an event that isn't a call.
 */
export function callSummary(event: TimelineEvent): string | null {
  if (!isCallEventType(event.type)) return null;
  const message = getMessageCallInfo(event);
  if (message) return message.missed ? KINDS.missed : withLength("Call", message.durationMs);
  const kind = (event.type.startsWith("call:") ? KINDS[event.type.slice("call:".length)] : undefined) ?? "Call";
  // The call log gives an outgoing call nobody answered no length.
  if (event.duration_ms === 0 && event.type === "call:outgoing") return `${kind} • no answer`;
  return withLength(kind, event.duration_ms);
}

function withLength(kind: string, durationMs: number | null): string {
  return durationMs ? `${kind} • ${formatShortDuration(durationMs)}` : kind;
}
