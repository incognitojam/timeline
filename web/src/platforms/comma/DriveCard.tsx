import { sourceLabel } from "@shared/sources";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import RouteOutline from "../../components/map/RouteOutline";
import SourceIcon from "../../components/SourceIcon";
import { type DriveRoute, fetchDriveRoute } from "../../lib/api";
import { formatShortDuration, formatTime } from "../../lib/format";
import { getSourceColorStyle } from "../../lib/source-styles";
import type { TimelineEvent } from "../../lib/types";

export default function DriveCard(props: { event: TimelineEvent; isHighlighted?: boolean }) {
  const [route, setRoute] = createSignal<DriveRoute | null>();
  createEffect(() => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    setRoute(undefined);
    void fetchDriveRoute(props.event.id, controller.signal).then(result => {
      if (!controller.signal.aborted) setRoute(result);
    }).catch(() => {
      if (!controller.signal.aborted) setRoute(null);
    });
  });
  const tracks = createMemo(() => {
    const lines = route()?.tracks?.filter(line => line.length > 1);
    return lines?.length ? lines : undefined;
  });
  const connect = () => {
    const url = route()?.connectUrl;
    return typeof url === "string" && /^https:\/\/connect\.comma\.ai\/[A-Za-z0-9]{16}\/[A-Za-z0-9_-]+$/.test(url) ? url : null;
  };
  const duration = () => {
    const ms = props.event.duration_ms;
    if (ms === null) return null;
    return ms >= 60_000 && ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : formatShortDuration(ms);
  };
  const colorStyle = () => getSourceColorStyle(props.event.source);

  return (
    <div class={`relative pl-8 pb-4 ${props.isHighlighted ? "ring-2 ring-ring rounded-lg" : ""}`}>
      <div class="absolute left-3 top-0 bottom-0 w-px bg-border timeline-spine" />
      <div class="absolute left-1 top-1 w-5 h-5 rounded-full flex items-center justify-center source-icon" style={colorStyle()}>
        <SourceIcon source={props.event.source} class="w-3 h-3" />
      </div>
      <div class={`@container rounded-lg text-xs text-muted-foreground ${props.isHighlighted ? "bg-accent" : "bg-card"}`}>
        <div class="journey-summary p-3">
          <div class="flex flex-wrap gap-x-1 @[18rem]:gap-x-2 items-baseline">
            <span class="font-mono">
              {formatTime(props.event.timestamp)}
              <Show when={props.event.end_timestamp}>{end => <>{" – "}{formatTime(end())}</>}</Show>
            </span>
            <span class="font-medium source-label" style={colorStyle()}>{sourceLabel(props.event.source)}</span>
          </div>
          <h3 class="mt-2 @[40rem]:mt-1.5 text-base @md:text-lg font-medium tracking-tight leading-tight @[40rem]:leading-6 text-foreground wrap-anywhere">
            <Show when={route()?.startPlace && route()?.endPlace} fallback={
              route()?.startPlace ? `From ${route()?.startPlace}` : route()?.endPlace ? `To ${route()?.endPlace}` : "Drive"
            }>
              {route()?.startPlace} <span class="block @md:inline"><span class="text-muted-foreground">→</span> {route()?.endPlace}</span>
            </Show>
          </h3>
          <div class="mt-1 @[40rem]:mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span class="tabular-nums @md:text-[13px]">
              {props.event.title}
              <Show when={duration()}>{d => <>{props.event.title && " · "}{d()}</>}</Show>
            </span>
            <Show when={route() === null}><span role="status">Route unavailable</span></Show>
            <Show when={connect()}>
              {href => (
                <a href={href()} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"
                  class="inline-flex gap-1 items-center font-medium text-primary hover:underline">
                  Open in Connect <span aria-hidden="true">↗</span>
                </a>
              )}
            </Show>
          </div>
          <Show when={tracks()} keyed>
            {lines => <RouteOutline source={props.event.source} id={props.event.id} kind="drive" tracks={lines} />}
          </Show>
        </div>
      </div>
    </div>
  );
}
