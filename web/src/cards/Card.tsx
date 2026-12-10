import { For, type JSX, Show, createSignal } from "solid-js";
import { sourceLabel } from "@shared/sources";
import SourceIcon from "../components/SourceIcon";
import { getSourceColorStyle } from "../lib/source-styles";
import { decodeThumbHash } from "../lib/thumbhash";
import ClampedText from "./ClampedText";
import type { CardSpec } from "./types";

interface Props {
  spec: CardSpec;
  source: string;
  time: string;
  highlighted?: boolean;
}

/** Draws a card description on the timeline's spine. */
export default function Card(props: Props) {
  const colorStyle = () => getSourceColorStyle(props.source);
  // The image that failed to load, if any. A card whose image can't be shown takes the compact layout
  // rather than keeping an empty tile; a different image gets its own try.
  const [failedSrc, setFailedSrc] = createSignal<string>();
  const media = () => (props.spec.media && props.spec.media.src !== failedSrc() ? props.spec.media : undefined);

  const eyebrow = () => (
    <>
      <span class="font-medium source-label" style={colorStyle()}>
        {sourceLabel(props.source)}
      </span>
      <Show when={props.spec.eyebrow}>
        <span class="text-muted-foreground">{props.spec.eyebrow}</span>
      </Show>
    </>
  );
  const heading = () => (
    <>
      <p class="text-sm font-medium truncate">{props.spec.title}</p>
      <Show when={props.spec.subtitle}>
        <p class="text-sm text-muted-foreground truncate">{props.spec.subtitle}</p>
      </Show>
    </>
  );
  const details = (): JSX.Element => (
    <>
      <Show when={props.spec.facts?.length}>
        <p class="text-xs text-muted-foreground mt-1">
          {/* Each fact stays whole when the line wraps. */}
          <For each={props.spec.facts}>
            {(fact, i) => (
              <>
                <Show when={i() > 0}> · </Show>
                <span class="whitespace-nowrap">{fact}</span>
              </>
            )}
          </For>
        </p>
      </Show>
      <Show when={props.spec.body}>{(body) => <ClampedText text={body()} />}</Show>
    </>
  );

  return (
    <div class={`relative pl-8 pb-4 ${props.highlighted ? "ring-2 ring-ring rounded-lg" : ""}`}>
      <div class="absolute left-3 top-0 bottom-0 w-px bg-border timeline-spine" />
      <div
        class="absolute left-1 top-1 w-5 h-5 rounded-full flex items-center justify-center source-icon"
        style={colorStyle()}
      >
        <SourceIcon source={props.source} class="w-3 h-3" />
      </div>

      <Show
        when={media()}
        fallback={
          <div class={`flex items-start gap-2 rounded-lg bg-card p-3 ${props.highlighted ? "bg-accent" : ""}`}>
            <span class="text-xs text-muted-foreground shrink-0 font-mono pt-0.5">{props.time}</span>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 mb-1 text-xs">{eyebrow()}</div>
              {heading()}
              {details()}
            </div>
          </div>
        }
      >
        {(shown) => {
          const placeholder = () => {
            const hash = shown().thumbhash;
            return hash ? decodeThumbHash(hash) : null;
          };
          return (
            // Narrow: a thumbnail beside the heading, details beneath. Wide: the image fills the card's left edge.
            <div class={`@container overflow-hidden rounded-xl bg-card shadow-sm ${props.highlighted ? "bg-accent" : ""}`}>
              <div class="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 p-3 @lg:grid-cols-[14rem_minmax(0,1fr)] @lg:grid-rows-[auto_1fr] @lg:gap-x-4 @lg:p-0">
                <div
                  class="relative aspect-[4/3] overflow-hidden rounded-md bg-muted bg-cover bg-center @lg:row-span-2 @lg:aspect-auto @lg:min-h-32 @lg:rounded-none"
                  style={placeholder() ? { "background-image": `url(${placeholder()})` } : undefined}
                >
                  {/* Decorative: the title beside it says what it is. */}
                  <img
                    src={shown().src}
                    alt=""
                    class="absolute inset-0 h-full w-full object-cover"
                    loading="lazy"
                    onError={() => setFailedSrc(shown().src)}
                  />
                </div>
                <div class="min-w-0 @lg:pt-3 @lg:pr-4">
                  <div class="flex items-center gap-2 mb-1 text-xs">
                    {eyebrow()}
                    <span class="ml-auto shrink-0 font-mono text-muted-foreground">{props.time}</span>
                  </div>
                  {heading()}
                </div>
                <div class="col-span-2 min-w-0 @lg:col-span-1 @lg:col-start-2 @lg:pb-3 @lg:pr-4">{details()}</div>
              </div>
            </div>
          );
        }}
      </Show>
    </div>
  );
}
