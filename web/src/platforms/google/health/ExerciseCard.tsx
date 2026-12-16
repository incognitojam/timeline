import { exerciseDetails } from "@platforms/google/health/shared/exercise";
import { sourceLabel } from "@shared/sources";
import { createMemo, createSignal, Show } from "solid-js";
import { formatShortDuration, formatTime } from "../../../lib/format";
import { getSourceColorStyle } from "../../../lib/source-styles";
import type { TimelineEvent } from "../../../lib/types";
import { IconDirectionsWalk, IconFavorite, IconFitnessCenter, IconMap } from "../../../ui/icons";
import WorkoutMap from "./WorkoutMap";

// Keep the local clock at each end, even for workouts crossing a zone change.
function clock(time: TimelineEvent["timestamp"]) {
  return typeof time === "string" ? time.slice(11, 16) : formatTime(time);
}

export default function ExerciseCard(props: { event: TimelineEvent; isHighlighted?: boolean }) {
  const [expanded, setExpanded] = createSignal<number>();
  const open = () => expanded() === props.event.id && details().hasGps;
  const colorStyle = () => getSourceColorStyle(props.event.source);
  const details = createMemo(() => {
    let raw: unknown;
    try {
      raw = JSON.parse(props.event.raw_data);
    } catch {
      return exerciseDetails(null);
    }
    return exerciseDetails(raw);
  });
  const duration = () => {
    const ms = details().activeMs ?? props.event.duration_ms;
    if (!ms) return null;
    return ms >= 60_000 && ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : formatShortDuration(ms);
  };
  const qualifier = () => !details().activeMs ? "elapsed" : details().walking ? "walking" : "active";

  return (
    <div class={`relative pl-8 pb-4 ${props.isHighlighted ? "ring-2 ring-ring rounded-lg" : ""}`}>
      <div class="absolute left-3 top-0 bottom-0 w-px bg-border timeline-spine" />
      <div
        class="absolute left-1 top-1 w-5 h-5 rounded-full flex items-center justify-center source-icon"
        style={colorStyle()}
      >
        <Show when={details().walking} fallback={<IconFitnessCenter class="w-3.5 h-3.5" aria-hidden />}>
          <IconDirectionsWalk class="w-3.5 h-3.5" aria-hidden />
        </Show>
      </div>
      <div class={`@container relative isolate overflow-hidden rounded-lg text-xs text-muted-foreground ${props.isHighlighted ? "bg-accent" : "bg-card"}`}>
        <div class={open() ? "workout-expanded flex flex-col justify-center pointer-events-none px-4 pt-4" : "p-3"}>
          <div class="flex items-baseline flex-wrap gap-x-2 gap-y-1">
            <span class="font-mono">
              {clock(props.event.timestamp)}
              <Show when={props.event.end_timestamp}>
                {(end) => <>{" – "}{clock(end())}</>}
              </Show>
            </span>
            <span class="font-medium source-label" style={colorStyle()}>{sourceLabel(props.event.source)}</span>
            <span class="wrap-anywhere">{props.event.title}</span>
          </div>
          <Show when={details().distance || duration()}>
            {(headline) => (
              <div class="flex items-baseline flex-wrap gap-x-2.5 gap-y-1 mt-1.5">
                <span class={`${open() ? "text-3xl" : "text-2xl"} font-medium leading-none tracking-tight text-foreground`}>{headline()}</span>
                <Show when={duration()}>
                  {(time) => (
                    <span>
                      <Show when={details().distance}>
                        <span class="font-medium text-foreground">{time()}</span>{" "}
                      </Show>
                      {qualifier()}
                    </span>
                  )}
                </Show>
              </div>
            )}
          </Show>
          <Show when={details().steps || details().bpm || details().autoDetected}>
            <div class="inline-flex items-center flex-wrap gap-x-3 gap-y-1 mt-2 mr-3">
              <Show when={details().steps}>
                {(steps) => <span><span class="font-medium text-foreground">{steps().toLocaleString()}</span> steps</span>}
              </Show>
              <Show when={details().bpm}>
                {(bpm) => (
                  <span class="inline-flex items-center gap-1">
                    <IconFavorite class="w-3.5 h-3.5" aria-hidden />
                    <span class="font-medium text-foreground">{Math.round(bpm())}</span> bpm avg
                  </span>
                )}
              </Show>
              <Show when={details().autoDetected}>Auto-detected</Show>
            </div>
          </Show>
          <Show when={details().hasGps}>
            <div class={open() ? "flex items-center flex-wrap gap-x-3 mt-2 pb-3" : "inline-flex items-center mt-1"}>
              <button type="button" class="pointer-events-auto inline-flex items-center gap-1 py-1 text-primary hover:underline"
                aria-expanded={open()}
                onClick={() => setExpanded(id => id === props.event.id ? undefined : props.event.id)}>
                <IconMap class="w-4 h-4" aria-hidden />
                {open() ? "Hide route" : "Show route"}
              </button>
              <Show when={open() && props.event.id} keyed>
                {id => <WorkoutMap id={id} />}
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
