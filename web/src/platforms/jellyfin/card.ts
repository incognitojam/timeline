import type { EventArtwork } from "@shared/artwork";
import { type PlayedItem, playedItem, totalQualifier } from "@platforms/jellyfin/shared/plays";
import type { CardSpec } from "../../cards/types";
import { formatDuration, formatShortDuration } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";

const KINDS: Record<string, string> = { "jellyfin:movie": "Movie", "jellyfin:episode": "Episode" };

function episodeNumber(item: PlayedItem): string | null {
  return item.ParentIndexNumber != null && item.IndexNumber != null ? `S${item.ParentIndexNumber} E${item.IndexNumber}` : null;
}

/** Time played, marked as a ceiling when any play in it was cut to the item's runtime. */
export function playDuration(...plays: TimelineEvent[]): string | null {
  const qualifier = totalQualifier(plays);
  if (qualifier === null) return null;
  return qualifier + formatShortDuration(plays.reduce((sum, e) => sum + (e.duration_ms ?? 0), 0));
}

/** How much of the item was watched and on what: "Watched 42m of 44m on Living room". */
function watched(event: TimelineEvent, item: PlayedItem | null, device: string | undefined): string | null {
  const length = playDuration(event);
  if (!length) return null;
  const runtime = item?.RunTimeTicks ? ` of ${formatDuration(item.RunTimeTicks / 10_000)}` : "";
  return `Watched ${length}${runtime}${device ? ` on ${device}` : ""}`;
}

/** One play. Without the item, all that is known is the title the server logged. */
export function describePlay(event: TimelineEvent, artwork?: EventArtwork): CardSpec {
  const item = playedItem(event.raw_data);
  const device = (JSON.parse(event.raw_data) as { session?: { DeviceName?: string } }).session?.DeviceName;
  return {
    media: artwork && { src: `/api/media/${artwork.path}`, thumbhash: artwork.thumbhash },
    eyebrow: KINDS[event.type],
    title: item?.Name ?? event.title ?? "Untitled",
    subtitle: item?.SeriesName ? [item.SeriesName, episodeNumber(item)].filter(Boolean).join(" · ") : undefined,
    // A year tells one movie from its remake; it says nothing about an episode.
    facts: [watched(event, item, device), event.type === "jellyfin:movie" && item?.ProductionYear?.toString()].filter(
      (fact): fact is string => Boolean(fact),
    ),
    body: item?.Overview || undefined,
  };
}
