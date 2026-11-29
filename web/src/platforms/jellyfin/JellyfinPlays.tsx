import { For, Show } from "solid-js";
import { isCappedPlay, playItem } from "@platforms/jellyfin/shared/plays";
import type { TimelineEvent } from "../../lib/types";
import { formatDuration, formatTime } from "../../lib/format";

interface Props {
  events: TimelineEvent[];
  highlightEventId?: number;
  setEventRef?: (eventId: number, el: HTMLDivElement) => void;
}

// Plays as short as the 30-second threshold would otherwise read "0m".
const length = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : formatDuration(ms));

/** Time played, marked as a ceiling when any play in it was cut to the item's runtime. */
export function playDuration(...plays: TimelineEvent[]): string | null {
  // A sitting of unknown length leaves no total worth stating.
  if (plays.some((e) => e.duration_ms === null)) return null;
  const total = plays.reduce((sum, e) => sum + (e.duration_ms ?? 0), 0);
  return (plays.some(isCappedPlay) ? "up to " : "") + length(total);
}

// Back-to-back plays of one item: a stop and restart, or several sittings.
function byItem(events: TimelineEvent[]): TimelineEvent[][] {
  const entries: TimelineEvent[][] = [];
  let previous: string | null = null;
  for (const event of events) {
    const item = playItem(event);
    const last = entries.at(-1);
    if (last && item && item === previous) last.push(event);
    else entries.push([event]);
    previous = item;
  }
  return entries;
}

/** A Jellyfin session's rows: one per item watched, listing each sitting when there were several. */
export default function JellyfinPlays(props: Props) {
  return (
    <For each={byItem(props.events)}>
      {(plays) => {
        const highlighted = (event: TimelineEvent) => event.id === props.highlightEventId;
        const ref = (el: HTMLDivElement) => {
          // A lone play's row is its anchor; a sitting's own row is set below.
          if (plays.length === 1) props.setEventRef?.(plays[0].id, el);
        };
        return (
          <div
            id={plays.length === 1 ? `event-${plays[0].id}` : undefined}
            ref={ref}
            class="border-b border-border/50 last:border-b-0 pl-14 pr-3 py-2"
          >
            <div class="flex items-start gap-2">
              <span class="text-xs text-muted-foreground shrink-0 w-12 font-mono">{formatTime(plays[0].timestamp)}</span>
              <div class="flex-1 min-w-0">
                <span class={`text-sm ${plays.length === 1 && highlighted(plays[0]) ? "bg-yellow-500/20 px-1 rounded" : ""}`}>
                  {plays[0].title}
                </span>
                <Show when={playDuration(...plays)}>
                  {(total) => <span class="text-xs text-muted-foreground"> &middot; {total()}</span>}
                </Show>
                <Show when={plays.length > 1}>
                  <ul class="mt-1 space-y-0.5 text-xs text-muted-foreground" aria-label="Sittings">
                    <For each={plays}>
                      {(event) => (
                        <li>
                          <div
                            id={`event-${event.id}`}
                            ref={(el) => props.setEventRef?.(event.id, el)}
                            class={highlighted(event) ? "bg-yellow-500/20 px-1 rounded w-fit" : ""}
                          >
                            <span class="font-mono">{formatTime(event.timestamp)}</span>
                            <Show when={playDuration(event)}>{(length) => <> &middot; {length()}</>}</Show>
                          </div>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            </div>
          </div>
        );
      }}
    </For>
  );
}
