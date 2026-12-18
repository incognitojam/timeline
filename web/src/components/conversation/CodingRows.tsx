import { createMemo, createSignal, For, type JSX, Show } from "solid-js";
import { isActivity, parseAIContent } from "../../lib/ai-events";
import type { ContentBlock } from "../../lib/content-blocks";
import { createKeyedRecords } from "../../lib/createKeyedRecords";
import type { TimelineEvent } from "../../lib/types";
import { IconChevronRight, IconTerminal } from "../../ui/icons";

interface Row {
  id: number;
  events: TimelineEvent[];
  activity: boolean;
}

function rows(events: TimelineEvent[], previousRows: Row[], standalone?: (event: TimelineEvent) => boolean) {
  // Reuse a group's key when paging adds calls to its beginning.
  const anchors = new Set(previousRows.map(row => row.id));
  const result: Row[] = [];
  for (const event of events) {
    const activity = !standalone?.(event) && isActivity(parseAIContent(event));
    const previous = result.at(-1);
    if (activity && previous?.activity) {
      if (anchors.has(event.id)) previous.id = event.id;
      previous.events.push(event);
    } else result.push({ id: event.id, events: [event], activity });
  }
  return result;
}

function activityLabel(name?: string) {
  switch (name) {
    case "Read": return "read";
    case "Bash": case "exec": case "exec_command": return "command";
    case "Edit": case "Write": case "Delete": case "apply_patch": return "edit";
    case "Grep": case "WebSearch": case "web_search": return "search";
    case "Agent": case "Task": case "spawn_agent": return "subagent";
    default: return "tool call";
  }
}

function summary(events: TimelineEvent[], resolve?: (id: string) => ContentBlock | undefined) {
  const counts = new Map<string, number>();
  let failed = false;
  let hasResult = false;
  for (const event of events) {
    for (const block of parseAIContent(event)) {
      if (block.type === "tool_result") {
        hasResult = true;
        if (block.error) failed = true;
      }
      if (block.type !== "tool_use") continue;
      if (block.id && resolve?.(block.id)?.error) failed = true;
      const label = activityLabel(block.name);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  const labels = Array.from(counts, ([label, count]) =>
    `${count} ${label}${count === 1 ? "" : label === "search" ? "es" : "s"}`);
  if (!labels.length) labels.push(hasResult ? "Tool results" : "Reasoning");
  if (failed) labels.push("Error");
  return labels.join(" · ");
}

export interface CodingRowsProps {
  events: TimelineEvent[];
  renderMessage: (event: TimelineEvent) => JSX.Element;
  standalone?: (event: TimelineEvent) => boolean;
  reveal?: (event: TimelineEvent) => boolean;
  rangeMode?: boolean;
  resolveToolResult?: (id: string) => ContentBlock | undefined;
}

export function CodingRows(props: CodingRowsProps) {
  const grouped = createMemo<Row[]>(previous => rows(props.events, previous, props.standalone), []);
  const records = createKeyedRecords(grouped, row => row.id);
  return (
    <div class="mx-auto max-w-3xl [overflow-wrap:anywhere]">
      <For each={records()}>
        {({ value }) => {
          const target = createMemo(() => value().events.find(event => props.reveal?.(event))?.id);
          const [toggle, setToggle] = createSignal<{ target?: number; open: boolean }>();
          const open = () => {
            if (props.rangeMode) return true;
            const state = toggle();
            return state && state.target === target() ? state.open : target() !== undefined;
          };
          const messages = () => <For each={value().events}>{props.renderMessage}</For>;
          return (
            <Show when={value().activity} fallback={messages()}>
              <div class="my-2">
                <Show when={!props.rangeMode}>
                  <button type="button" class="flex items-center gap-2 py-1 text-left text-sm text-muted-foreground hover:text-foreground cursor-pointer"
                    aria-expanded={open()} onClick={() => setToggle({ target: target(), open: !open() })}>
                    <IconTerminal class="size-4" aria-hidden="true" />
                    {summary(value().events, props.resolveToolResult)}
                    <IconChevronRight class="size-4" classList={{ "rotate-90": open() }} aria-hidden="true" />
                  </button>
                </Show>
                <Show when={open()}>
                  <div class="ml-2 border-l border-border pl-2">{messages()}</div>
                </Show>
              </div>
            </Show>
          );
        }}
      </For>
    </div>
  );
}
