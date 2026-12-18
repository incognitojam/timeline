import { MAX_CORRECTION_LENGTH, transcriptMatches, validCorrectionText } from "@shared/transcript-corrections";
import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { useEditTranscript } from "../../lib/queries";
import Dialog from "../../ui/Dialog";

type Turn = { text: string; start: number };
type SelectedText = { find: string; turn: number; start: number };

export interface CorrectionDraft {
  eventId: number;
  runId: number;
  revision: string;
  turns: Turn[];
  selection?: SelectedText;
}

/** Keep selection inside one turn, excluding the timestamp and speaker label. */
export function selectedText(list: HTMLElement): SelectedText | undefined {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const span = node instanceof Element ? node : node.parentElement;
  if (!span?.hasAttribute("data-turn") || !list.contains(span)) return;
  const raw = range.toString();
  const find = raw.trim();
  if (!validCorrectionText(find)) return;
  const before = range.cloneRange();
  before.selectNodeContents(span);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length + raw.indexOf(find);
  // Don't offer to correct part of a word.
  if (!transcriptMatches([{ text: span.textContent }], find).some(match => match.start === start)) return;
  return { find, turn: Number(span.getAttribute("data-turn")), start };
}

export function offset(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds) % 60).padStart(2, "0")}`;
}

function matchCount(n: number) {
  return `${n} ${n === 1 ? "match" : "matches"}`;
}

function normalize(text: string) {
  return text.trim().replace(/\s+/gu, " ");
}

export default function CorrectTranscript(props: { draft: CorrectionDraft; close: () => void }) {
  const { turns, selection, eventId, runId, revision } = props.draft;
  const [find, setFind] = createSignal(selection?.find ?? "");
  const [replacement, setReplacement] = createSignal("");
  const matches = createMemo(() => transcriptMatches(turns, find()));
  const initial = selection ? matches().findIndex(m => m.turn === selection.turn && m.start === selection.start) : -1;
  const [selected, setSelected] = createSignal(new Set(initial < 0 ? [] : [initial]));
  const all = () => selected().size === matches().length;
  const replace = createMemo(() => normalize(replacement()));
  const save = useEditTranscript();
  const canSave = () => selected().size > 0 && validCorrectionText(replace()) && replace() !== find() && !save.isPending;
  const field = "block mt-1.5 w-full rounded-md border border-border bg-background px-2.5 py-2 text-base text-foreground focus-visible:outline-primary";
  let list: HTMLDivElement | undefined;
  onMount(() => {
    const row = list?.children[initial];
    if (list && row instanceof HTMLElement && row.offsetTop + row.offsetHeight > list.clientHeight) {
      list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
    }
  });
  function toggle(index: number) {
    const next = new Set(selected());
    if (!next.delete(index)) next.add(index);
    setSelected(next);
  }
  function submit() {
    if (!canSave()) return;
    const correction = { find: find(), replace: replace(), matches: [...selected()].sort((a, b) => a - b) };
    save.mutate({ eventId, runId, revision, correction }, { onSuccess: props.close });
  }

  return (
    <Dialog open title="Correct transcript" onClose={props.close} class="max-w-[486px] max-sm:p-4">
      <form class="space-y-4 text-sm" autocomplete="off" onSubmit={event => { event.preventDefault(); submit(); }}>
        <div class="grid grid-cols-[1fr_auto_1fr] items-end gap-2 text-xs text-muted-foreground">
          <Show when={selection} fallback={
            <label>Find
              <input class={field} placeholder="Case-sensitive" maxLength={MAX_CORRECTION_LENGTH} onInput={e => {
                setFind(normalize(e.currentTarget.value));
                setSelected(new Set(matches().length ? [0] : []));
              }} />
            </label>
          }>
            <label>Selected text
              <input class={`${field} bg-muted`} readonly tabindex={-1} value={find()} />
            </label>
          </Show>
          <span aria-hidden="true" class="pb-3">→</span>
          <label>Replace with
            <input class={field} maxLength={MAX_CORRECTION_LENGTH} onInput={e => setReplacement(e.currentTarget.value)} />
          </label>
        </div>
        <div>
          <div class="flex items-center justify-between gap-2 pb-2 text-xs">
            <span>{matchCount(matches().length)} in this call</span>
            <Show when={matches().length > 1}>
              <button type="button" class="text-primary hover:underline"
                onClick={() => setSelected(all() ? new Set() : new Set(matches().keys()))}>
                {all() ? "Select none" : "Select all"}
              </button>
            </Show>
          </div>
          <div ref={list} class="relative max-h-[40vh] overflow-y-auto">
            <For each={matches()}>{(match, index) => {
              const turn = turns[match.turn];
              const checked = () => selected().has(index());
              const context = 42;
              return (
                <label class="grid grid-cols-[auto_auto_1fr] items-baseline gap-2 border-t border-border py-2.5 cursor-pointer">
                  <input type="checkbox" class="accent-primary" checked={checked()} onChange={() => toggle(index())} />
                  <span class="font-mono text-xs text-muted-foreground">{offset(turn.start)}</span>
                  <span class="[overflow-wrap:anywhere]">
                    {match.start > context ? "…" : ""}{turn.text.slice(Math.max(0, match.start - context), match.start)}
                    <mark class={checked() ? "rounded-sm bg-primary/15 text-primary" : "rounded-sm bg-muted text-foreground"}>
                      {checked() && replace() ? replace() : find()}
                    </mark>
                    {turn.text.slice(match.end, match.end + context)}{turn.text.length > match.end + context ? "…" : ""}
                  </span>
                </label>
              );
            }}</For>
          </div>
        </div>
        <Show when={save.error}>{error => <p role="alert" class="text-xs text-destructive">{error().message}</p>}</Show>
        <div class="flex justify-between items-center gap-2 border-t border-border pt-3">
          <span class="text-xs text-muted-foreground">This version only · 0 credits</span>
          <button type="submit" class="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50" disabled={!canSave()}>
            {save.isPending ? "Saving…" : `Replace ${matchCount(selected().size)}`}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
