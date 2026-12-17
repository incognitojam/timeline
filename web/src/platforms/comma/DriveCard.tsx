import { sourceLabel } from "@shared/sources";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { projectRoute } from "../../components/map/projectRoute";
import SourceIcon from "../../components/SourceIcon";
import { type DriveRoute, fetchDriveRoute } from "../../lib/api";
import { formatShortDuration, formatTime } from "../../lib/format";
import { getSourceColorStyle } from "../../lib/source-styles";
import type { TimelineEvent } from "../../lib/types";

function DriveOutline(props: { tracks: NonNullable<DriveRoute["tracks"]> }) {
  const { path, x, y, endX, endY } = projectRoute(props.tracks);
  return (
    <svg role="img" aria-label="Drive route with a circle at the start and a square at the finish"
      viewBox="0 0 400 204" fill="none"
      class="mt-3 h-24 w-1/3 @[18rem]:w-[36%] shrink-0 text-teal-700 dark:text-teal-300 @md:mt-0 @md:h-28 @md:w-2/5">
      <g stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
        <path d={path} stroke-width="7" stroke-opacity=".12" vector-effect="non-scaling-stroke" />
        <path d={path} stroke-width="2.5" vector-effect="non-scaling-stroke" />
      </g>
      <circle cx={x} cy={y} r="10" class="fill-card" stroke="currentColor" stroke-width="5" />
      <rect x={endX - 10} y={endY - 10} width="20" height="20" rx="3" fill="currentColor" class="stroke-card" stroke-width="3" />
    </svg>
  );
}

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
        <div class="flex items-center p-3 @md:px-4">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap gap-x-1 @[18rem]:gap-x-2 items-baseline">
              <span class="font-mono">
                {formatTime(props.event.timestamp)}
                <Show when={props.event.end_timestamp}>{end => <>{" – "}{formatTime(end())}</>}</Show>
              </span>
              <span class="font-medium source-label" style={colorStyle()}>{sourceLabel(props.event.source)}</span>
            </div>
            <h3 class="mt-2 text-base @md:text-lg font-medium tracking-tight leading-tight text-foreground wrap-anywhere">
              <Show when={route()?.startPlace && route()?.endPlace} fallback={
                route()?.startPlace ? `From ${route()?.startPlace}` : route()?.endPlace ? `To ${route()?.endPlace}` : "Drive"
              }>
                {route()?.startPlace} <span class="block @md:inline"><span class="text-muted-foreground">→</span> {route()?.endPlace}</span>
              </Show>
            </h3>
            <p class="mt-1 tabular-nums @md:text-[13px]">
              {props.event.title}
              <Show when={duration()}>{d => <>{props.event.title && " · "}{d()}</>}</Show>
            </p>
            <Show when={route() === null}><p role="status" class="mt-2">Route unavailable</p></Show>
            <Show when={connect()}>
              {href => (
                <a href={href()} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"
                  class="mt-2 @md:mt-3 inline-flex gap-1 items-center font-medium text-primary hover:underline">
                  Open in Connect <span aria-hidden="true">↗</span>
                </a>
              )}
            </Show>
          </div>
          <Show when={tracks()} keyed>{lines => <DriveOutline tracks={lines} />}</Show>
        </div>
      </div>
    </div>
  );
}
