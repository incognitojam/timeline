import { For, Show, createMemo } from "solid-js";
import { playedEpisode, playItem, totalQualifier } from "@platforms/jellyfin/shared/plays";
import type { TimelineEvent } from "../../lib/types";
import { formatShortDuration, formatTime } from "../../lib/format";

interface Props {
  events: TimelineEvent[];
  highlightEventId?: number;
  setEventRef?: (eventId: number, el: HTMLDivElement) => void;
}

/** Time played, marked as a ceiling when any play in it was cut to the item's runtime. */
function playDuration(...plays: TimelineEvent[]): string | null {
  const qualifier = totalQualifier(plays);
  if (qualifier === null) return null;
  return qualifier + formatShortDuration(plays.reduce((sum, e) => sum + (e.duration_ms ?? 0), 0));
}

// When the day narrows, put the time above the title and let the thumbnail span both rows.
export const narrowPlayLayout = "@max-sm:grid grid-cols-[minmax(0,1fr)_auto] grid-flow-col grid-rows-[auto_auto] gap-y-1";

export function PlayThumbnail(props: { event?: TimelineEvent }) {
  return (
    <Show when={props.event?.jellyfin_artwork && props.event.id} keyed>
      {(id) => (
        <img
          src={`/api/events/${id}/jellyfin-artwork`}
          alt=""
          loading="lazy"
          class="shrink-0 self-center object-cover rounded-md row-span-2 w-[86px] h-[62px] @lg:w-32 @lg:h-[72px]"
          onError={e => { e.currentTarget.hidden = true; }}
        />
      )}
    </Show>
  );
}

export function PlayTitle(props: { plays: TimelineEvent[]; highlighted?: boolean }) {
  const title = createMemo(() => {
    const event = props.plays[0];
    const episode = event.type === "jellyfin:episode" ? playedEpisode(event.raw_data) : null;
    return {
      name: episode?.name ?? event.title,
      details: [episode?.series, episode?.number, playDuration(...props.plays)].filter(Boolean).join(" · "),
    };
  });
  return (
    <>
      <span class="block text-sm font-medium wrap-anywhere" classList={{ "bg-yellow-500/20 px-1 rounded": props.highlighted }}>
        {title().name}
      </span>
      <Show when={title().details}>
        {(details) => <span class="block text-xs text-muted-foreground mt-0.5 text-balance wrap-anywhere">{details()}</span>}
      </Show>
    </>
  );
}

// Back-to-back plays of one item by one viewer: a stop and restart, or several sittings.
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
        const artwork = () => plays.find(play => play.jellyfin_artwork);
        const highlighted = (event: TimelineEvent) => event.id === props.highlightEventId;
        const ref = (el: HTMLDivElement) => {
          // A lone play's row is its anchor; a sitting's own row is set below.
          if (plays.length === 1) props.setEventRef?.(plays[0].id, el);
        };
        return (
          <div
            id={plays.length === 1 ? `event-${plays[0].id}` : undefined}
            ref={ref}
            class="border-b border-border/50 last:border-b-0 pl-3 @lg:pl-14 pr-3 py-2"
          >
            <div class="flex items-start gap-2" classList={{ [narrowPlayLayout]: !!artwork() }}>
              <span class="text-xs text-muted-foreground shrink-0 min-w-12 font-mono">{formatTime(plays[0].timestamp)}</span>
              <div class="flex-1 min-w-0">
                <PlayTitle plays={plays} highlighted={plays.length === 1 && highlighted(plays[0])} />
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
              <PlayThumbnail event={artwork()} />
            </div>
          </div>
        );
      }}
    </For>
  );
}
