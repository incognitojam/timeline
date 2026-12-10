import { type PlayedItem, isCappedPlay, playedItem, totalQualifier } from "@platforms/jellyfin/shared/plays";
import type { CardSpec } from "../../cards/types";
import { formatDuration, formatShortDuration } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";

const KINDS: Record<string, string> = { "jellyfin:movie": "Film", "jellyfin:episode": "Episode" };

function episodeNumber(item: PlayedItem): string | null {
  return item.ParentIndexNumber != null && item.IndexNumber != null ? `S${item.ParentIndexNumber} E${item.IndexNumber}` : null;
}

/** Time played, marked as a ceiling when any play in it was cut to the item's runtime. */
export function playDuration(...plays: TimelineEvent[]): string | null {
  const qualifier = totalQualifier(plays);
  if (qualifier === null) return null;
  return qualifier + formatShortDuration(plays.reduce((sum, e) => sum + (e.duration_ms ?? 0), 0));
}

function watched(event: TimelineEvent, item: PlayedItem | null): string | null {
  const length = playDuration(event);
  if (!length) return null;
  // A capped time already is the runtime, so naming the runtime again adds nothing.
  return item?.RunTimeTicks && !isCappedPlay(event)
    ? `Watched ${length} of ${formatDuration(item.RunTimeTicks / 10_000)}`
    : `Watched ${length}`;
}

/** One play. Without the item, all that is known is the title the server logged. */
export function describePlay(event: TimelineEvent): CardSpec {
  const item = playedItem(event.raw_data);
  const device = (JSON.parse(event.raw_data) as { session?: { DeviceName?: string } }).session?.DeviceName;
  return {
    eyebrow: KINDS[event.type],
    title: item?.Name ?? event.title ?? "Untitled",
    subtitle: item?.SeriesName ? [item.SeriesName, episodeNumber(item)].filter(Boolean).join(" · ") : undefined,
    facts: [watched(event, item), item?.ProductionYear?.toString(), item?.Genres?.join(", "), device].filter(
      (fact): fact is string => Boolean(fact),
    ),
    body: item?.Overview || undefined,
  };
}
