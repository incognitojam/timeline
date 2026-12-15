import type { EventArtwork } from "@shared/artwork";
import { jellyfinMeta } from "@platforms/jellyfin/meta";
import type { CardSpec } from "../cards/types";
import type { TimelineEvent } from "../lib/types";
import { describePlay } from "./jellyfin/card";

/**
 * Each source's card: its event in, a card description out. A source without
 * one keeps the shared event card. Only the timeline imports this, so the
 * descriptions stay out of `PLATFORM_DISPLAYS`, which every page loads.
 */
const DESCRIBE: Record<string, (event: TimelineEvent, artwork?: EventArtwork) => CardSpec> = {
  [jellyfinMeta.id]: describePlay,
};

export function describeEvent(event: TimelineEvent, artwork?: EventArtwork): CardSpec | null {
  return Object.hasOwn(DESCRIBE, event.source) ? DESCRIBE[event.source](event, artwork) : null;
}
