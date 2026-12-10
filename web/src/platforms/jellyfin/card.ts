import { type PlayedItem, playedItem } from "@platforms/jellyfin/shared/plays";
import type { CardSpec } from "../../cards/types";
import { formatDuration } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";
import { playDuration } from "./JellyfinPlays";

const KINDS: Record<string, string> = { "jellyfin:movie": "Film", "jellyfin:episode": "Episode" };

function episodeNumber(item: PlayedItem): string | null {
  return item.ParentIndexNumber != null && item.IndexNumber != null ? `S${item.ParentIndexNumber} E${item.IndexNumber}` : null;
}

function watched(event: TimelineEvent, item: PlayedItem | null): string | null {
  const length = playDuration(event);
  if (!length) return null;
  return item?.RunTimeTicks ? `Watched ${length} of ${formatDuration(item.RunTimeTicks / 10_000)}` : `Watched ${length}`;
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
