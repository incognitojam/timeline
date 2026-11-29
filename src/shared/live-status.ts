/**
 * The connection of a source that stores what its service pushes instead of
 * only polling (Google Messages with Live updates on). Shared by
 * `/api/status`, the status page, MCP freshness and the sync view.
 */
export type LiveState = "live" | "connecting" | "reconnecting" | "phone_not_responding" | "restarting" | "repair_needed";

export interface LiveStatus {
  state: LiveState;
  /** When the connection entered this state (ISO 8601). */
  since: string;
  /** When pushed messages were last stored (ISO 8601). */
  lastPushAt: string | null;
}

/** One phrase for the status; `time` writes a moment, relative ("5m ago") or absolute. */
export function describeLiveStatus(status: LiveStatus, time: (iso: string) => string): string {
  switch (status.state) {
    case "live":
      return status.lastPushAt ? `live, last push ${time(status.lastPushAt)}` : `live, connected ${time(status.since)}, nothing pushed yet`;
    case "connecting":
      return `connecting, started ${time(status.since)}`;
    case "reconnecting":
      return `reconnecting, started ${time(status.since)}`;
    case "phone_not_responding":
      return `phone not responding, noticed ${time(status.since)}`;
    case "restarting":
      return `restarting, stopped ${time(status.since)}`;
    case "repair_needed":
      return `re-pair needed, rejected ${time(status.since)}`;
  }
}
