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
 * uncapped play time. A runtime-capped duration would end it too early.
 */
export function playEnd(event: Play): number | null {
  if (event.end_timestamp) return new Date(event.end_timestamp).getTime();
  if (!event.timestamp) return null;
  const session = event.raw_data ? raw(event.raw_data).session : undefined;
  const open = session ? Number(session.PlayDuration) * 1000 : (event.duration_ms ?? 0);
  return new Date(event.timestamp).getTime() + open;
}

/** The Jellyfin item a play was of, from either the plugin row or the activity log. */
export function playItem(event: Play & { raw_data: string }): string | null {
  const data = raw(event.raw_data);
  const id = data.session?.ItemId ?? data.start?.ItemId;
  return id ? id.toLowerCase().replaceAll("-", "") : null;
}

/**
 * Whether the stored duration was cut to the item's runtime: the play was open
 * longer than the item lasts, so the figure is an upper bound on time watched.
 */
export function isCappedPlay(event: Play & { raw_data: string }): boolean {
  if (event.duration_ms === null) return false;
  const data = raw(event.raw_data);
  const open = data.session ? Number(data.session.PlayDuration) * 1000 : data.estimatedElapsedMs;
  return typeof open === "number" && open > event.duration_ms;
}
