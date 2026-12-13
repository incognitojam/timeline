import { type JSX, Show } from "solid-js";
import { sourceLabel } from "@shared/sources";
import type { TimelineEvent } from "../../lib/types";
import { getSourceColorStyle } from "../../lib/source-styles";
import { formatShortDuration, formatTime } from "../../lib/format";
import SourceIcon from "../../components/SourceIcon";

export default function RecordingCard(props: {
  event: TimelineEvent;
  isHighlighted?: boolean;
  label?: string;
  children: JSX.Element;
}) {
  const colorStyle = () => getSourceColorStyle(props.event.source);
  return (
    <div class={`relative pl-8 pb-4 ${props.isHighlighted ? "ring-2 ring-ring rounded-lg" : ""}`}>
      <div class="absolute left-3 top-0 bottom-0 w-px bg-border timeline-spine" />
      <div
        class="absolute left-1 top-1 w-5 h-5 rounded-full flex items-center justify-center source-icon"
        style={colorStyle()}
      >
        <SourceIcon source={props.event.source} class="w-3 h-3" />
      </div>

      <div class={`rounded-lg bg-card p-3 ${props.isHighlighted ? "bg-accent" : ""}`}>
        <div class="flex items-start gap-2">
          <span class="text-xs text-muted-foreground shrink-0 font-mono pt-0.5">
            {formatTime(props.event.timestamp)}
            <Show when={props.event.end_timestamp}>
              {(end) => <>{" – "}{formatTime(end())}</>}
            </Show>
          </span>

          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-2 mb-1 flex-wrap">
              <span class="text-xs font-medium source-label" style={colorStyle()}>
                {sourceLabel(props.event.source)}
              </span>
              <span class="text-xs text-muted-foreground">
                {props.label}
                <Show when={props.event.duration_ms}>
                  {(ms) => <>{props.label && " • "}{formatShortDuration(ms())}</>}
                </Show>
              </span>
            </div>
            {props.children}
          </div>
        </div>
      </div>
    </div>
  );
}
