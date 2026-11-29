import { jellyfinMeta } from "../meta";

/** Plays shorter than this are left off the day view; they stay in the database. */
export const MIN_SHOWN_PLAY_MS = 30_000;

interface Play {
  source: string;
  timestamp: string | Date | null;
  duration_ms: number | null;
}

export const isJellyfin = (event: { source: string }) => event.source === jellyfinMeta.id;

export function isBriefPlay(event: Play) {
  return isJellyfin(event) && event.duration_ms !== null && event.duration_ms < MIN_SHOWN_PLAY_MS;
}

/** When a play ended, as far as its duration says. */
export function playEnd(event: Play): number | null {
  if (!event.timestamp) return null;
  return new Date(event.timestamp).getTime() + (event.duration_ms ?? 0);
}

// Plugin rows store { session, item }; activity-log rows store { start, stop, estimatedElapsedMs }.
function raw(event: Play & { raw_data: string }) {
  return JSON.parse(event.raw_data) as {
    session?: { ItemId: string; PlayDuration: string };
    start?: { ItemId: string | null };
    estimatedElapsedMs?: number | null;
  };
}

/** The Jellyfin item a play was of, from either the plugin row or the activity log. */
export function playItem(event: Play & { raw_data: string }): string | null {
  const data = raw(event);
  const id = data.session?.ItemId ?? data.start?.ItemId;
  return id ? id.toLowerCase().replaceAll("-", "") : null;
}

/**
 * Whether the stored duration was cut to the item's runtime: the play was open
 * longer than the item lasts, so the figure is an upper bound on time watched.
 */
export function isCappedPlay(event: Play & { raw_data: string }): boolean {
  if (event.duration_ms === null) return false;
  const data = raw(event);
  const open = data.session ? Number(data.session.PlayDuration) * 1000 : data.estimatedElapsedMs;
  return typeof open === "number" && open > event.duration_ms;
}
