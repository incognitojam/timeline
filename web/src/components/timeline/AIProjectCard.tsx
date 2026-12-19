import { sourceLabel } from "@shared/sources";
import { createMemo, createSignal, For, Show } from "solid-js";
import { DayProjectIcon } from "../../platforms/t3code/T3ProjectIcon";
import { formatTime } from "../../lib/format";
import { getSourceColorStyle } from "../../lib/source-styles";
import type { TimelineEvent } from "../../lib/types";
import { IconChevronDown, IconGridView } from "../../ui/icons";
import type { DayGroup } from "./aiProjectGroups";

function threadTitle(event: TimelineEvent, project: string, index: number): string {
  const title = event.conversation_title ?? event.title;
  if (!title || title === project) return `Thread ${index + 1}`;
  return title.startsWith(`${project}: `) ? title.slice(project.length + 2) : title;
}

export default function AIProjectCard(props: { group: DayGroup; highlightEventId?: number; onOpen?: (event: TimelineEvent) => void }) {
  const [expanded, setExpanded] = createSignal(false);
  const target = createMemo(() => props.highlightEventId === undefined ? undefined :
    props.group.events.find(event => event.id === props.highlightEventId));
  return (
    <>
      <button
        type="button"
        aria-expanded={expanded()}
        onClick={() => setExpanded(value => !value)}
        class="flex w-full items-start gap-2 rounded-lg p-3 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/30 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <time class="min-w-12 shrink-0 pt-0.5 font-mono" datetime={props.group.timeRange.start ?? undefined}>
          {formatTime(props.group.timeRange.start)}
        </time>
        <span class="min-w-0 flex-1">
          <span class="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span class="source-label font-medium" style={getSourceColorStyle(props.group.source)}>
              {sourceLabel(props.group.source)}
            </span>
            <span>{props.group.summary}</span>
          </span>
          <span class="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Show when={props.group.source === "t3code"}>
              <DayProjectIcon icon={props.group.events[0].t3_project_icon} project={props.group.label} />
            </Show>
            <span class="truncate">{props.group.label}</span>
          </span>
        </span>
        <IconChevronDown aria-hidden="true" class={`size-4 shrink-0 transition-transform ${expanded() ? "rotate-180" : ""}`} />
      </button>
      <Show when={expanded()}>
        <For each={props.group.projectThreads}>
          {(event, index) => (
            <button
              type="button"
              class="flex min-h-11 w-full items-center gap-2 border-t border-border/50 px-3 py-2 text-left text-sm hover:bg-accent/30 focus-visible:outline-2 focus-visible:outline-ring"
              classList={{ "bg-accent": target()?.conversation_id === event.conversation_id }}
              aria-current={target()?.conversation_id === event.conversation_id ? "true" : undefined}
              onClick={() => {
                const linked = target();
                props.onOpen?.(linked && linked.conversation_id === event.conversation_id ? linked : event);
              }}
            >
              <span class="min-w-12 shrink-0 font-mono text-xs text-muted-foreground">{formatTime(event.timestamp)}</span>
              <span class="flex-1 truncate">{threadTitle(event, props.group.label, index())}</span>
              <IconGridView class="size-4 shrink-0 text-muted-foreground" aria-label="Opens conversation pane" />
            </button>
          )}
        </For>
      </Show>
    </>
  );
}
