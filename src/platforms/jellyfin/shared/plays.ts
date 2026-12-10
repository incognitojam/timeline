import { jellyfinMeta } from "../meta";

/** Plays shorter than this are left off the day view; they stay in the database. */
export const MIN_SHOWN_PLAY_MS = 30_000;

interface Play {
  source: string;
  timestamp: string | Date | null;
  end_timestamp?: string | Date | null;
  duration_ms: number | null;
  raw_data?: string;
}

export const isJellyfin = (event: { source: string }) => event.source === jellyfinMeta.id;

export function isBriefPlay(event: Play) {
  return isJellyfin(event) && event.duration_ms !== null && event.duration_ms < MIN_SHOWN_PLAY_MS;
}

// Plugin rows store { session, item }; activity-log rows store { start, stop, estimatedElapsedMs }.
function raw(data: string) {
  return JSON.parse(data) as {
    session?: { ItemId: string; PlayDuration: string };
    start?: { ItemId: string | null };
    estimatedElapsedMs?: number | null;
  };
}

/**
 * When a play stopped: the activity log's stop, or the plugin's start plus its
 * uncapped play time. The plugin leaves out pauses the client reported, so for
 * its rows this is an estimate that can fall before the real stop.
 */
export function playEnd(event: Play): number | null {
  if (event.end_timestamp) return new Date(event.end_timestamp).getTime();
  if (!event.timestamp) return null;
  const session = event.raw_data ? raw(event.raw_data).session : undefined;
  const open = session ? Number(session.PlayDuration) * 1000 : (event.duration_ms ?? 0);
  return new Date(event.timestamp).getTime() + open;
}

/** Who watched which Jellyfin item, from either the plugin row or the activity log. */
export function playItem(event: Play & { raw_data: string; source_account: string | null }): string | null {
  const data = raw(event.raw_data);
  const id = data.session?.ItemId ?? data.start?.ItemId;
  // Plugin rows keep the server ID's case; activity rows store it lowercased.
  return id ? (event.source_account ?? "").toLowerCase() + "/" + id.toLowerCase().replaceAll("-", "") : null;
}

/** Whether the stored duration was cut to the item's runtime, making it a ceiling on time watched. */
export function isCappedPlay(event: Play): boolean {
  if (event.duration_ms === null || !event.raw_data) return false;
  const data = raw(event.raw_data);
  const open = data.session ? Number(data.session.PlayDuration) * 1000 : data.estimatedElapsedMs;
  return typeof open === "number" && open > event.duration_ms;
}

/**
 * How to qualify a total of these events' durations: "up to " when a Jellyfin
 * play in it was capped, null when one has no duration so the total says
 * nothing, and "" otherwise.
 */
export function totalQualifier(events: Play[]): "" | "up to " | null {
  const plays = events.filter(isJellyfin);
  if (plays.some((e) => e.duration_ms === null)) return null;
  return plays.some(isCappedPlay) ? "up to " : "";
}

/** What a play's event kept about the film or episode played. Activity-log rows hold no overview or genres. */
export interface PlayedItem {
  Name?: string | null;
  SeriesName?: string | null;
  ParentIndexNumber?: number | null;
  IndexNumber?: number | null;
  ProductionYear?: number | null;
  /** In 100 ns units. */
  RunTimeTicks?: number | null;
  Overview?: string;
  Genres?: string[];
}

/** The item a play was of, or null when the server no longer had it by the time Timeline first asked. */
export function playedItem(rawData: string): PlayedItem | null {
  const data = JSON.parse(rawData) as {
    item?: PlayedItem | null;
    start?: { item?: PlayedItem | null };
    stop?: { item?: PlayedItem | null } | null;
  };
  return data.item ?? data.start?.item ?? data.stop?.item ?? null;
}
