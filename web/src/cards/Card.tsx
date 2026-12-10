import { Show, createSignal } from "solid-js";
import { sourceLabel } from "@shared/sources";
import SourceIcon from "../components/SourceIcon";
import { getSourceColorStyle } from "../lib/source-styles";
import type { CardSpec } from "./types";

interface Props {
  spec: CardSpec;
  source: string;
  time: string;
  highlighted?: boolean;
}

/** Draws a card description on the timeline's spine. */
export default function Card(props: Props) {
  const [open, setOpen] = createSignal(false);
  const colorStyle = () => getSourceColorStyle(props.source);

  return (
    <div class={`relative pl-8 pb-4 ${props.highlighted ? "ring-2 ring-ring rounded-lg" : ""}`}>
      <div class="absolute left-3 top-0 bottom-0 w-px bg-border timeline-spine" />
      <div
        class="absolute left-1 top-1 w-5 h-5 rounded-full flex items-center justify-center source-icon"
        style={colorStyle()}
      >
        <SourceIcon source={props.source} class="w-3 h-3" />
      </div>

      <div class={`flex items-start gap-2 rounded-lg bg-card p-3 ${props.highlighted ? "bg-accent" : ""}`}>
        <span class="text-xs text-muted-foreground shrink-0 font-mono pt-0.5">{props.time}</span>
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-2 mb-1 text-xs">
            <span class="font-medium source-label" style={colorStyle()}>
              {sourceLabel(props.source)}
            </span>
            <Show when={props.spec.eyebrow}>
              <span class="text-muted-foreground">{props.spec.eyebrow}</span>
            </Show>
          </div>
          <p class="text-sm font-medium truncate">{props.spec.title}</p>
          <Show when={props.spec.subtitle}>
            <p class="text-sm text-muted-foreground truncate">{props.spec.subtitle}</p>
          </Show>
          <Show when={props.spec.facts?.length}>
            <p class="text-xs text-muted-foreground mt-1">{props.spec.facts?.join(" · ")}</p>
          </Show>
          <Show when={props.spec.body}>
            <button
              type="button"
              class="mt-1 text-left text-sm text-muted-foreground"
              aria-expanded={open()}
              onClick={() => setOpen(!open())}
            >
              <span class={open() ? "" : "line-clamp-2"}>{props.spec.body}</span>
            </button>
          </Show>
        </div>
      </div>
    </div>
  );
}
