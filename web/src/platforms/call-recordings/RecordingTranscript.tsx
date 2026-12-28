import { MAX_SCRIBE_SPEAKERS } from "@platforms/call-recordings/shared/recording";
import VocabularyLists from "./VocabularyLists";
import { KEYTERM_ERROR, splitTerms, validKeyterms } from "@shared/keyterms";
import { createEffect, createMemo, createSelector, createSignal, For, Match, onCleanup, Show, Suspense, Switch } from "solid-js";
import { estimateTranscription, fetchLevellingSuggestion } from "../../lib/api";
import type { AudioPreparation, SeenVersion, RecordingTranscript as Transcript, TranscriptRun, TranscriptSpeaker } from "../../lib/api";
import { useChooseTranscript, useEditTranscript, useRecordingTranscript, useRequestTranscription, useTranscriptionStatus } from "../../lib/queries";
import { formatShortDuration } from "../../lib/format";
import { IconChevronDown } from "../../ui/icons";
import Dialog from "../../ui/Dialog";
import CompareTranscripts from "./CompareTranscripts";
import CorrectTranscript, { type CorrectionDraft, offset, selectedText } from "./CorrectTranscript";
import type { RecordingPosition } from "./RecordingPlayer";
import LoadError from "../../ui/LoadError";

/** Turns shown before "Show all". */
const PREVIEW_TURNS = 6;

const SELECT = "-ml-1 rounded-sm border border-transparent bg-transparent px-1 py-0.5 hover:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const SMALL_BUTTON =
  "rounded-sm border border-border px-2.5 py-1 text-xs transition-colors enabled:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const PRIMARY_BUTTON =
  "rounded-sm bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground transition-colors enabled:hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const BUTTON =
  "rounded-sm px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** "Scribe v3" for `elevenlabs/scribe_v3`. */
export function engineLabel(engine: string): string {
  const match = /^elevenlabs\/scribe_v(\d+)$/.exec(engine);
  return match ? `Scribe v${match[1]}` : engine;
}

function runDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

type Turns = NonNullable<TranscriptRun["turns"]>;

/** "Scribe v3 · levelled · 4 Dec": what made a version, and when. */
function versionLabel(run: TranscriptRun): string {
  return `${engineLabel(run.engine)} · ${run.preparation === "levelled" ? "levelled · " : ""}${runDate(run.finishedAt ?? run.requestedAt)}`;
}

/** "New · levelled · 11 Dec", as the comparison heads a version's column; with the model when the two versions' differ. */
function columnLabel(role: string, run: TranscriptRun, other: TranscriptRun): string {
  const model = run.engine !== other.engine ? `${engineLabel(run.engine)} · ` : "";
  return `${role} · ${model}${run.preparation === "levelled" ? "levelled · " : ""}${runDate(run.finishedAt ?? run.requestedAt)}`;
}

/** Why a new version might come out differently, or null. */
function olderInputsHint(run: TranscriptRun, engines: string[]): string | null {
  if (run.olderInputs === "model" && engines[0]) return `${engineLabel(engines[0])} is available`;
  if (run.olderInputs === "levelling") return "Levelling has changed since";
  return null;
}

/** How a new version's length compares with the current one's. */
function moreWords(current: TranscriptRun, other: TranscriptRun): string {
  const difference = (other.words ?? 0) - (current.words ?? 0);
  if (difference === 0) return "the same number of words";
  const count = Math.abs(difference);
  return `${count.toLocaleString()} ${difference > 0 ? "more" : "fewer"} ${count === 1 ? "word" : "words"}`;
}

/** The whole transcript as plain text, one line per turn as the card shows it. */
export function transcriptText(turns: Turns): string {
  return turns.map((turn) => `${turn.time} ${turn.speaker ? turn.speaker + ": " : ""}${turn.text}`).join("\n");
}

/** Copies the whole transcript, shown or not; "Copied" fades back so copying again is announced again. */
function CopyTranscript(props: { turns: Turns }) {
  const [copied, setCopied] = createSignal<boolean | null>(null);
  let reset: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(reset));
  async function copy() {
    clearTimeout(reset);
    setCopied(null);
    try {
      // Undefined outside a secure context (plain HTTP on another host), which lands in the catch.
      await navigator.clipboard.writeText(transcriptText(props.turns));
      setCopied(true);
      reset = setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied(false);
    }
  }
  return (
    <>
      <button type="button" class="hover:text-foreground hover:underline" onClick={() => void copy()}>
        {copied() ? "Copied" : "Copy transcript"}
      </button>
      <span role="status" class="sr-only">{copied() ? "Copied the transcript" : ""}</span>
      <Show when={copied() === false}>
        <p role="alert" class="basis-full text-destructive">Could not copy. Select the transcript and copy it instead.</p>
      </Show>
    </>
  );
}

type Parties = NonNullable<Transcript["parties"]>;

function suggestedSpeaker(speakers: TranscriptSpeaker[], parties: Parties, speaker: TranscriptSpeaker) {
  if (speaker.name !== null || speakers.length !== 2 || speakers.some(each => !each.turnCount) || !parties.self || !parties.allOthers || parties.others.length !== 1) return;
  const other = speakers.find(each => each.id !== speaker.id)?.name;
  if (other === parties.self) return parties.others[0];
  if (other === parties.others[0]) return parties.self;
}

/** The names as shown, by speaker id; null-prototype, so no speaker id can reach Object.prototype. */
function currentNames(speakers: TranscriptSpeaker[]): Record<string, string> {
  const names: Record<string, string> = Object.create(null);
  for (const each of speakers) if (each.name !== null) names[each.id] = each.name;
  return names;
}

/** The first button in `root`'s first speaker question, or null. */
function firstChoice(root: HTMLElement | undefined): HTMLButtonElement | null {
  return root?.querySelector<HTMLButtonElement>("[role=group] button") ?? null;
}

/** Offer names alongside the first few lines from this speaker. */
function NameSpeaker(props: {
  speaker: TranscriptSpeaker;
  parties: Parties;
  call: boolean;
  suggested?: string;
  onlyOne: boolean;
  pending: boolean;
  /** Saves the name; resolves true once saved. */
  onName: (name: string) => Promise<boolean>;
}) {
  const [typing, setTyping] = createSignal(false);
  const [typed, setTyped] = createSignal("");
  let someoneElse: HTMLButtonElement | undefined;
  let form: HTMLFormElement | undefined;
  // "Me" is offered only when Timeline has the owner's name, so a pronoun is never stored as one.
  // Plain strings, so a refreshed transcript keeps the same buttons (and focus).
  const choices = () => {
    const names = new Set<string>();
    if (props.suggested) names.add(props.suggested);
    if (props.parties.self) names.add(props.parties.self);
    for (const name of props.parties.others) names.add(name);
    if (props.call) {
      names.add("Voicemail");
      names.add("Automated system");
    }
    return [...names];
  };
  function stopTyping() {
    setTyping(false);
    someoneElse?.focus();
  }
  const choiceClass = (name: string) => `${SMALL_BUTTON}${props.speaker.name === name ? " bg-accent font-medium" : ""}`;
  return (
    <div role="group" aria-label={`Name ${props.speaker.label}`} class="space-y-1.5">
      <p class="text-xs">
        <Show when={props.onlyOne}><span class="text-muted-foreground">Scribe heard one voice, so perhaps only one side was recorded. </span></Show>
        <span class="font-medium">{props.speaker.name ? `${props.speaker.label} is ${props.speaker.name}` : `Who is ${props.speaker.label}?`}</span>
        <span class="text-muted-foreground"> · {props.speaker.turnCount === 1 ? "1 turn" : `${props.speaker.turnCount} turns`}</span>
      </p>
      <ul class="space-y-0.5 text-xs text-muted-foreground">
        <For each={props.speaker.samples}>{(sample) => <li class="[overflow-wrap:anywhere]">“{sample}”</li>}</For>
      </ul>
      <Show
        when={typing()}
        fallback={
          <div class="flex flex-wrap gap-1.5">
            <For each={choices()}>
              {(name) => (
                <button type="button" class={choiceClass(name)} disabled={props.pending} aria-pressed={props.speaker.name === name} onClick={() => void props.onName(name)}>
                  {name === props.parties.self ? "Me" : name}
                  <Show when={name === props.suggested}><span class="ml-1 text-primary">Suggested</span></Show>
                </button>
              )}
            </For>
            <button type="button" ref={someoneElse} class={SMALL_BUTTON} disabled={props.pending} onClick={() => { setTyped(""); setTyping(true); }}>{choices().length ? "Someone else…" : "Enter a name…"}</button>
          </div>
        }
      >
        <form
          ref={form}
          class="flex flex-wrap items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            const name = typed().trim().replace(/\s+/g, " ");
            if (name === "") return;
            void props.onName(name).then((saved) => {
              if (!saved || !typing()) return;
              // Renaming keeps this question on screen; once saved, back to the choices, taking focus along only if it was in the field.
              const active = document.activeElement;
              const wasHere = active === document.body || (form?.contains(active) ?? false);
              setTyping(false);
              if (wasHere) someoneElse?.focus();
            });
          }}
        >
          <input
            ref={(input) => queueMicrotask(() => input.focus())}
            type="text"
            maxLength={80}
            aria-label={`Name of ${props.speaker.label}`}
            class="min-w-0 rounded-sm border border-border bg-background px-2 py-1 text-xs"
            value={typed()}
            onInput={(event) => setTyped(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === "Escape") stopTyping(); }}
          />
          <button type="submit" class={SMALL_BUTTON} disabled={props.pending || typed().trim() === ""}>Save</button>
          <button type="button" class={SMALL_BUTTON} onClick={stopTyping}>Cancel</button>
        </form>
      </Show>
    </div>
  );
}

/**
 * Asks who the first unnamed speaker is, or, when renaming, shows every
 * speaker. Naming re-renders the transcript on the server; nothing is sent
 * to ElevenLabs.
 */
function SpeakerNames(props: {
  call: boolean;
  eventId: number;
  /** The run the names are for. */
  runId: number;
  revision?: string;
  speakers: TranscriptSpeaker[];
  parties: Parties;
  renaming: boolean;
  onDone: () => void;
  /** Where focus goes once no question is left to answer. */
  onAnswered: () => void;
}) {
  const naming = useEditTranscript();
  let panel: HTMLDivElement | undefined;
  // Keyed by id, so a saved answer re-renders a question in place rather than replacing the focused button.
  const active = () => props.speakers.filter(speaker => speaker.turnCount > 0);
  const shownIds = () => (props.renaming ? active() : active().filter((speaker) => speaker.name === null).slice(0, 1)).map((speaker) => speaker.id);
  const speaker = (id: string) => props.speakers.find((each) => each.id === id);
  /**
   * Saves `names`. Focus is moved only when the update took it away from where
   * it was (the pressed button was disabled, or its question was answered and
   * removed); if it moved on to something else meanwhile, it stays there.
   */
  async function save(names: Record<string, string>): Promise<boolean> {
    // Safari does not focus a clicked button, so focus may be on the body already.
    const active = document.activeElement;
    const pressed = active instanceof HTMLElement && active !== document.body ? active : null;
    let saved = false;
    try {
      await naming.mutateAsync({ eventId: props.eventId, runId: props.runId, revision: props.revision, names, previous: currentNames(props.speakers) });
      saved = true;
    } catch {
      // Shown from naming.error.
    }
    queueMicrotask(() => {
      const focused = document.activeElement;
      if (focused && focused !== document.body && focused !== pressed) return;
      if (pressed?.isConnected) {
        pressed.focus();
        return;
      }
      // A panel with nothing left to ask is detached but still holds its old questions.
      const next = panel?.isConnected ? firstChoice(panel) : null;
      if (next) next.focus();
      else props.onAnswered();
    });
    return saved;
  }
  return (
    <Show when={shownIds().length > 0}>
      <div ref={panel} class="mt-3 space-y-3 rounded-md border border-border bg-muted/40 p-3">
        <For each={shownIds()}>
          {(id) => (
            <Show when={speaker(id)}>
              {(current) => (
                <NameSpeaker
                  speaker={current()}
                  parties={props.parties}
                  call={props.call}
                  suggested={props.call ? suggestedSpeaker(props.speakers, props.parties, current()) : undefined}
                  onlyOne={props.call && props.speakers.length === 1}
                  pending={naming.isPending}
                  onName={(name) => save({ ...currentNames(props.speakers), [id]: name })}
                />
              )}
            </Show>
          )}
        </For>
        <Show when={naming.error}>{(error) => <p role="alert" class="text-xs text-destructive">{error().message}</p>}</Show>
        <Show when={props.renaming}>
          <div class="flex flex-wrap gap-2 text-xs">
            <button type="button" class={SMALL_BUTTON} disabled={naming.isPending} onClick={() => { naming.reset(); props.onDone(); }}>Done</button>
            <button type="button" class={SMALL_BUTTON} disabled={naming.isPending} onClick={() => save({})}>Clear names</button>
          </div>
        </Show>
      </div>
    </Show>
  );
}

interface SpeakerSelection {
  eventId: number;
  runId: number;
  revision: string;
  speakers: TranscriptSpeaker[];
  from: number;
  turn: Turns[number];
  later: { index: number; turn: Turns[number] }[];
}

function ChangeSpeaker(props: { selection: SpeakerSelection; close: () => void }) {
  const save = useEditTranscript();
  const [through, setThrough] = createSignal(props.selection.from);
  const [choice, setChoice] = createSignal("");
  const [name, setName] = createSignal("");
  const count = () => 1 + props.selection.later.filter(item => item.index <= through()).length;
  const field = "block mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm focus-visible:outline-primary";
  const canSave = () => choice() !== "" && (choice() !== "new" || name().trim() !== "") && !save.isPending;
  function submit() {
    if (!canSave()) return;
    const { eventId, runId, revision, speakers, from } = props.selection;
    const target = choice() === "restore" ? null : choice() === "new" ? { name: name() }
      : choice() === "auto" ? { name: "Automated system" } : { id: choice().slice(3) };
    save.mutate({ eventId, runId, revision, previous: currentNames(speakers), edit: { from, through: through(), target } }, { onSuccess: props.close });
  }
  return (
    <Dialog open title="Change speaker" onClose={props.close} class="max-w-[420px] max-sm:p-4">
      <form class="space-y-4 text-sm" onSubmit={event => { event.preventDefault(); submit(); }}>
        <div class="border-l-2 border-border pl-3">
          <p class="text-xs text-muted-foreground">{offset(props.selection.turn.start)} · {props.selection.turn.speaker}</p>
          <p class="line-clamp-3 [overflow-wrap:anywhere]">{props.selection.turn.text}</p>
        </div>
        <Show when={props.selection.later.length}>
          <label class="block">Through
            <select class={field} onChange={event => setThrough(Number(event.currentTarget.value))}>
              <option value={props.selection.from}>This turn only</option>
              <For each={props.selection.later}>{item => (
                <option value={item.index}>{offset(item.turn.start)} · {item.turn.text.slice(0, 60)}</option>
              )}</For>
            </select>
          </label>
          <Show when={count() > 1}>
            <p class="-mt-2 text-xs text-muted-foreground" role="status">Only {props.selection.turn.speaker}’s {count()} turns will change.</p>
          </Show>
        </Show>
        <label class="block">Assign to
          <select class={field} onChange={event => setChoice(event.currentTarget.value)}>
            <option value="">Choose a speaker</option>
            <For each={props.selection.speakers.filter(s => s.id !== props.selection.turn.speakerId)}>{speaker => (
              <option value={`id:${speaker.id}`}>{speaker.name ? `${speaker.name} · ${speaker.label}` : speaker.label}</option>
            )}</For>
            <Show when={!props.selection.speakers.some(s => s.name === "Automated system")}>
              <option value="auto">Automated system</option>
            </Show>
            <option value="new">New speaker…</option>
            <Show when={props.selection.turn.originalSpeakerId !== undefined}>
              <option value="restore">Restore original speaker</option>
            </Show>
          </select>
        </label>
        <Show when={choice() === "new"}>
          <input aria-label="New speaker name" placeholder="Speaker name" class={field} maxLength={80} value={name()} onInput={event => setName(event.currentTarget.value)} />
        </Show>
        <Show when={save.error}>{error => <p role="alert" class="text-xs text-destructive">{error().message}</p>}</Show>
        <div class="flex justify-end gap-2">
          <button type="button" class={BUTTON} onClick={props.close}>Cancel</button>
          <button type="submit" class={PRIMARY_BUTTON} disabled={!canSave()}>{save.isPending ? "Saving…" : count() === 1 ? "Save" : `Save ${count()} turns`}</button>
        </div>
      </form>
    </Dialog>
  );
}

interface PlaybackProps {
  seek?: (seconds: number) => void;
  position?: RecordingPosition;
  clock?: (seconds: number) => string;
}

function TranscriptTurns(props: PlaybackProps & {
  call: boolean;
  eventId: number;
  /** The run the names are for. */
  runId: number;
  revision?: string;
  correctionCount?: number;
  turns: Turns;
  speakers: TranscriptSpeaker[];
  parties: Parties | null;
  footer: string;
  /** Why a new version might come out differently, or null. */
  hint: string | null;
  /** Offered when a new version can be asked for. */
  onRegenerate?: () => void;
  /** A new version is being made: how its audio is prepared, or null. */
  making: AudioPreparation | null;
  /** Offered when there is a version the current one replaced. */
  onComparePrevious?: () => void;
}) {
  const [selection, setSelection] = createSignal<SpeakerSelection>();
  function changeSpeaker(from: number) {
    const turn = props.turns[from];
    if (!turn || !props.revision) return;
    // Snapshot what the editor saw, even if a refetch updates the card in place.
    setSelection({
      eventId: props.eventId, runId: props.runId, revision: props.revision, from, turn: { ...turn },
      speakers: props.speakers.map(speaker => ({ ...speaker })),
      later: props.turns.flatMap((each, index) => index > from && each.speakerId === turn.speakerId ? [{ index, turn: { ...each } }] : []),
    });
  }
  const [expanded, setExpanded] = createSignal(false);
  const starts = createMemo(() => props.position ? props.turns.map(turn => turn.start) : []);
  const current = createMemo(() => {
    const seconds = props.position?.seconds();
    return seconds === undefined ? -1 : starts().findLastIndex(start => start <= seconds);
  });
  const isCurrent = createSelector(current);
  const scrollable = () => expanded() || !!props.position;
  let list: HTMLOListElement | undefined;
  const [text, setText] = createSignal<CorrectionDraft["selection"]>();
  const [draft, setDraft] = createSignal<CorrectionDraft>();
  const undo = useEditTranscript();
  createEffect(() => {
    setText(undefined);
    if (!props.call || !props.revision || draft()) return;
    const read = () => setText(list && selectedText(list));
    document.addEventListener("selectionchange", read);
    onCleanup(() => document.removeEventListener("selectionchange", read));
  });
  function correct(selection?: CorrectionDraft["selection"]) {
    if (!props.revision) return;
    setDraft({
      eventId: props.eventId, runId: props.runId, revision: props.revision, selection,
      turns: props.turns.map(({ text, start }) => ({ text, start })),
    });
  }
  function undoCorrection() {
    if (!props.revision) return;
    undo.mutate({ eventId: props.eventId, runId: props.runId, revision: props.revision, correction: { undo: true } });
  }
  let followedTop = 0;
  let followedSeek = 0;
  let pausedAt: number | undefined;
  function checkScroll() {
    if (!list) return;
    // Shorter content can force the browser to clamp the previous scroll position.
    followedTop = Math.min(followedTop, Math.max(0, list.scrollHeight - list.clientHeight));
    if (Math.abs(list.scrollTop - followedTop) > 1) pausedAt = props.position?.seekCount();
  }
  createEffect(() => {
    const index = current();
    const seeks = props.position?.seekCount();
    // Playback can advance before the browser delivers a manual scroll event.
    if (seeks === followedSeek) checkScroll();
    if (!list || seeks === undefined || pausedAt === seeks) return;
    if (index >= PREVIEW_TURNS && !expanded()) {
      setExpanded(true);
      return;
    }
    // Only scroll the transcript. scrollIntoView would also move the page.
    const row = list.children[index];
    if (index < 0) list.scrollTop = 0;
    else if (row instanceof HTMLElement) {
      const top = row.offsetTop;
      if (top < list.scrollTop || top + row.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = top - Math.max(0, (list.clientHeight - row.offsetHeight) / 2);
      }
    }
    // A seek may have resumed following with the new turn already visible.
    followedTop = list.scrollTop;
    followedSeek = seeks;
  });
  const [renaming, setRenaming] = createSignal(false);
  const shown = () => (expanded() ? props.turns : props.turns.slice(0, PREVIEW_TURNS));
  const anyNamed = () => props.speakers.some((speaker) => speaker.name !== null);
  let root: HTMLDivElement | undefined;
  let renameButton: HTMLButtonElement | undefined;
  /** After the DOM settles: "Rename speakers" once it is back, or the transcript's first footer button. */
  function focusFooter() {
    queueMicrotask(() => (renameButton?.isConnected ? renameButton : root?.querySelector<HTMLButtonElement>("[data-transcript-footer] button"))?.focus());
  }
  function startRenaming() {
    setRenaming(true);
    queueMicrotask(() => firstChoice(root)?.focus());
  }
  return (
    <div ref={root} class="mt-3 border-t border-border pt-2">
      <Show when={props.parties}>
        {(parties) => (
          <SpeakerNames
            call={props.call}
            eventId={props.eventId}
            runId={props.runId}
            revision={props.revision}
            speakers={props.speakers}
            parties={parties()}
            renaming={renaming()}
            onDone={() => { setRenaming(false); focusFooter(); }}
            onAnswered={focusFooter}
          />
        )}
      </Show>
      <ol
        ref={list}
        class="relative mt-2 space-y-1.5"
        classList={{ "max-h-[32rem] overflow-y-auto pr-1": scrollable() }}
        aria-label="Transcript"
        tabindex={scrollable() ? 0 : undefined}
        onScroll={checkScroll}
      >
        <For each={shown()}>
          {(turn, index) => (
            <li class="grid grid-cols-[auto_1fr] gap-x-2 text-sm" aria-current={isCurrent(index()) ? "true" : undefined}
              classList={{ "rounded-sm border-l-2 border-transparent px-2 py-1 aria-[current=true]:border-primary aria-[current=true]:bg-primary/10": !!props.position }}>
              <Show when={props.seek} fallback={<span class="pt-0.5 font-mono text-xs text-muted-foreground">{turn.time}</span>}>
                {(seek) => (
                  <button type="button" class="self-start pt-0.5 font-mono text-xs text-primary hover:underline"
                    title={props.clock?.(turn.start)} onClick={() => seek()(turn.start)}>
                    {offset(turn.start)}
                  </button>
                )}
              </Show>
              <p class="relative min-w-0">
                <Show when={props.call && props.revision && turn.speakerId !== null}
                  fallback={<span class="text-xs font-medium text-muted-foreground">{turn.speaker}</span>}>
                  <button type="button" class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:underline"
                    classList={{ "max-w-[calc(100%-5rem)]": text()?.turn === index(), "max-w-full": text()?.turn !== index() }}
                    aria-label={`Change speaker at ${offset(turn.start)}, ${turn.speaker}`} onClick={() => changeSpeaker(index())}>
                    <span class="truncate">{turn.speaker}</span>
                    <IconChevronDown class="size-3 shrink-0" />
                  </button>
                </Show>
                <Show when={text()?.turn === index()}>
                  <button type="button" class="absolute right-0 top-0 rounded-sm bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground"
                    onPointerDown={e => e.preventDefault()} onClick={() => correct(text())}>Correct</button>
                </Show>
                <span data-turn={index()} class="block whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.text}</span>
              </p>
            </li>
          )}
        </For>
      </ol>
      <Show keyed when={selection()}>{selected => <ChangeSpeaker selection={selected} close={() => setSelection(undefined)} />}</Show>
      <Show keyed when={draft()}>{edit => <CorrectTranscript draft={edit} close={() => setDraft(undefined)} />}</Show>
      <div
        data-transcript-footer
        class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
      >
        <Show when={props.turns.length > PREVIEW_TURNS}>
          <button type="button" class="hover:text-foreground hover:underline" onClick={() => {
            if (expanded()) {
              pausedAt = props.position?.seekCount();
              if (list) list.scrollTop = 0;
            }
            setExpanded(!expanded());
          }}>
            {expanded() ? "Show less" : `Show all ${props.turns.length} turns`}
          </button>
        </Show>
        <CopyTranscript turns={props.turns} />
        <Show when={props.call && props.revision}>
          <button type="button" class="hover:text-foreground hover:underline" onClick={() => correct()}>Correct transcript</button>
          <Show when={props.correctionCount}>
            <button type="button" class="hover:text-foreground hover:underline" disabled={undo.isPending} onClick={undoCorrection}>Undo correction</button>
            <Show when={undo.error}>{error => <span role="alert" class="text-destructive">{error().message}</span>}</Show>
          </Show>
        </Show>
        <Show when={props.parties && anyNamed() && !renaming()}>
          <button type="button" ref={renameButton} class="hover:text-foreground hover:underline" onClick={startRenaming}>Rename speakers</button>
        </Show>
        <Show when={props.making} fallback={
          <Show when={props.onRegenerate}>
            {(regenerate) => <button type="button" class="hover:text-foreground hover:underline" onClick={() => regenerate()()}>Regenerate…</button>}
          </Show>
        }>
          <span role="status">{props.making === "levelled" ? "Making a new version, levelled…" : "Making a new version…"}</span>
        </Show>
        <span>{props.footer}</span>
        <Show when={props.hint}>{(hint) => <span>{hint()}</span>}</Show>
        <Show when={props.onComparePrevious}>
          {(compare) => <button type="button" class="hover:text-foreground hover:underline" onClick={() => compare()()}>Compare with previous</button>}
        </Show>
      </div>
    </div>
  );
}

/** A version as the card shows it, so a choice made from it is refused once it has changed. */
function seenVersion(run: TranscriptRun | null): SeenVersion | null {
  return run && { id: run.id, status: run.status };
}

/** The model row of the confirmation: the engines offered, the default first, as a select. */
function ModelChoice(props: { id: string; engines: string[]; chosen: string | null; onChoose: (engine: string) => void }) {
  return (
    <>
      <dt class="text-muted-foreground"><label for={props.id}>Model</label></dt>
      <dd>
        <select
          id={props.id}
          class={SELECT}
          value={props.chosen ?? props.engines[0] ?? ""}
          onChange={(event) => props.onChoose(event.currentTarget.value)}
        >
          <For each={props.engines}>
            {(each) => <option value={each}>{engineLabel(each)}</option>}
          </For>
        </select>
      </dd>
    </>
  );
}

/** The transcript of a recording, or what can be done to get one. */
export default function RecordingTranscript(props: PlaybackProps & {
  eventId: number;
  durationMs: number | null;
  playable: boolean;
  pixel?: boolean;
  onTimeZone?: (zone: string) => void;
}) {
  const query = useRecordingTranscript(() => props.eventId);
  const request = useRequestTranscription();
  const dismissing = useChooseTranscript();
  const [openedFor, setOpenedFor] = createSignal<number>();
  const confirming = () => openedFor() === props.eventId;
  const [chosenPreparation, setPreparation] = createSignal<AudioPreparation>("original");
  const [speakerLimit, setSpeakerLimit] = createSignal<number | null>(null);
  /** The engine chosen in the confirmation, or null for the default. */
  const [engine, setEngine] = createSignal<string | null>(null);
  const [comparing, setComparing] = createSignal<{ run: TranscriptRun; other: TranscriptRun; isNew: boolean; newVersion: SeenVersion | null } | null>(null);
  const plan = useTranscriptionStatus(confirming);

  const transcript = () => query.data;
  createEffect(() => {
    const zone = transcript()?.timeZone;
    if (zone !== undefined) props.onTimeZone?.(zone);
  });
  const preparation = () => transcript()?.levellingUnavailable === null ? chosenPreparation() : "original";
  const run = () => transcript()?.run ?? null;
  const newVersion = () => transcript()?.newVersion ?? null;
  /** A new version is offered beside a done transcript; the first transcription is asked for below. */
  const regenerating = () => run()?.status === "done";
  /** A new version being made, or made and not yet compared; until it is settled, neither another nor a switch back is offered. */
  const pending = () => newVersion()?.status === "sending" || newVersion()?.status === "done";
  const canRegenerate = () => regenerating() && transcript()?.unavailable === null && !pending();
  const [draft, setDraft] = createSignal("");
  const [initialCorrections, setInitialCorrections] = createSignal<string[]>([]);
  const [termRows, setTermRows] = createSignal(3);
  const corrections = createMemo(() => {
    if (!confirming() || props.pixel || run()) return [];
    const included = new Set(splitTerms(draft()).map(term => term.normalize().toLowerCase()));
    return initialCorrections().filter(term => included.has(term.normalize().toLowerCase()));
  });
  const [estimate, setEstimate] = createSignal<Transcript["estimate"]>();
  const [termError, setTermError] = createSignal("");
  createEffect(() => {
    if (openedFor() === undefined) return;
    const id = props.eventId;
    if (!confirming()) {
      setOpenedFor(undefined);
      return;
    }
    if (request.isPending || request.isSuccess) return;
    const terms = splitTerms(draft());
    setTermError("");
    setEstimate(undefined);
    if (JSON.stringify(initialCorrections()) !== JSON.stringify(transcript()?.correctedTerms ?? [])) {
      setTermError("Earlier corrections changed. Reopen to review the latest terms.");
      return;
    }
    if (!validKeyterms(terms)) {
      setTermError(KEYTERM_ERROR);
      return;
    }
    const original = transcript()?.estimate;
    if (!original) return;
    if (JSON.stringify(terms) === JSON.stringify(original.keyterms)) {
      setEstimate(original);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      estimateTranscription(id, terms, controller.signal).then(result => {
        if (!controller.signal.aborted) setEstimate(result);
      }, () => {
        if (!controller.signal.aborted) setTermError("Could not estimate. Edit the terms to retry.");
      });
    }, 200);
    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });
  /** Opens the comparison with the version the current one replaced. */
  const comparePrevious = () => {
    const shown = run();
    const previous = transcript()?.previous;
    if (shown?.status !== "done" || !previous || pending()) return undefined;
    return () => setComparing({ run: shown, other: previous, isNew: false, newVersion: seenVersion(newVersion()) });
  };
  const chargedBefore = () => transcript()?.possiblyCharged === true;
  /** The plan is known not to cover the estimate. The balance is read only once loaded, so this never suspends the card. */
  const short = () => {
    const remaining = plan.isSuccess ? plan.data?.balance?.remaining : undefined;
    const credits = estimate()?.credits;
    return remaining !== undefined && credits !== undefined && remaining < credits;
  };
  const canAsk = () => transcript()?.unavailable === null && (run() === null || run()?.canRetry === true);
  const hintEventId = () => confirming() && canAsk() && !run() && transcript()?.levellingUnavailable === null && props.eventId;
  const hintId = () => `levelling-hint-${props.eventId}`;

  const [showLists, setShowLists] = createSignal(false);
  let listsButton: HTMLButtonElement | undefined;

  function backToTerms() {
    setShowLists(false);
    listsButton?.focus();
  }

  function open() {
    setShowLists(false);
    request.reset();
    setPreparation(regenerating() ? "levelled" : "original");
    setEngine(null);
    const retry = newVersion() ?? run();
    setSpeakerLimit(retry?.canRetry ? retry.speakerLimit ?? null : null);
    const terms = transcript()?.estimate.keyterms ?? [];
    const earlier = transcript()?.correctedTerms ?? [];
    setInitialCorrections([...earlier]);
    setTermRows(earlier.length ? Math.max(3, terms.length) : 3);
    setDraft(terms.join("\n"));
    setOpenedFor(props.eventId);
  }

  const dialogTitle = () => showLists() ? "Vocabulary lists" : chargedBefore() ? "Pay to transcribe again?" : regenerating() ? "Make a new version of this transcript?" : "Transcribe this recording?";
  const submitLabel = () => request.isPending ? "Sending…" : chargedBefore() ? "Pay again" : regenerating() ? "Generate" : "Transcribe";
  const canSubmit = () => confirming() && !showLists() && !!estimate() && !request.isPending && !short();

  async function confirm(current: Transcript) {
    const confirmed = estimate();
    if (!confirmed || !canSubmit()) return;
    const eventId = props.eventId;
    await request.mutateAsync({
      eventId,
      quote: confirmed.quote,
      keyterms: confirmed.keyterms,
      acceptPossibleCharge: chargedBefore(),
      preparation: preparation(),
      engine: engine() ?? current.engines[0] ?? "",
      speakerLimit: speakerLimit(),
    });
    if (openedFor() === eventId) setOpenedFor(undefined);
  }

  return (
    <Show
      when={transcript()}
      fallback={
        <Show when={query.isLoadingError}>
          <LoadError what="the transcript" class="text-xs" onRetry={() => query.refetch()} />
        </Show>
      }
    >
      {(current) => (
        <>
          <Switch>
            <Match when={run()?.status === "done" && run()?.turns}>
              {(turns) => (
                <>
                  <TranscriptTurns
                    call={!props.pixel}
                    seek={props.seek}
                    position={props.position}
                    clock={props.clock}
                    eventId={props.eventId}
                    runId={(run() as TranscriptRun).id}
                    revision={run()?.revision}
                    correctionCount={run()?.correctionCount}
                    turns={turns()}
                    speakers={run()?.speakers ?? []}
                    parties={current().parties}
                    footer={versionLabel(run() as TranscriptRun)}
                    hint={olderInputsHint(run() as TranscriptRun, current().engines)}
                    making={newVersion()?.status === "sending" ? (newVersion()?.preparation ?? null) : null}
                    onRegenerate={canRegenerate() ? open : undefined}
                    onComparePrevious={comparePrevious()}
                  />
                  <Show when={!pending()}>
                    <For each={current().saved}>{other => (
                      <button type="button" class="mr-3 text-xs text-primary hover:underline"
                        onClick={() => setComparing({ run: run() as TranscriptRun, other, isNew: false, newVersion: seenVersion(newVersion()) })}>
                        Compare with {versionLabel(other)}
                      </button>
                    )}</For>
                  </Show>
                  <Show when={props.pixel && current().unavailable}>
                    {(reason) => <p class="mt-1 text-xs text-muted-foreground">{reason()}</p>}
                  </Show>
                  <Show when={newVersion()?.status === "done" && newVersion()}>
                    {(ready) => (
                      <p class="mt-2 flex flex-wrap items-baseline gap-x-2.5 text-xs text-muted-foreground">
                        <span>
                          <span class="mr-1.5 inline-block size-1.5 -translate-y-px rounded-full bg-primary" aria-hidden="true" />
                          {ready().preparation === "levelled" ? "A levelled version" : "A new version"} is ready, with {moreWords(run() as TranscriptRun, ready())}.
                        </span>
                        <button
                          type="button"
                          class="text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
                          onClick={() => setComparing({ run: run() as TranscriptRun, other: ready(), isNew: true, newVersion: seenVersion(ready()) })}
                        >
                          Compare
                        </button>
                      </p>
                    )}
                  </Show>
                  <Show when={(newVersion()?.status === "failed" || newVersion()?.status === "interrupted") && newVersion()}>
                    {(failed) => (
                      <p class="mt-2 text-xs">
                        <span role="alert" class="text-destructive">The new version failed: {failed().error} The transcript above is unchanged. </span>
                        <button
                          type="button"
                          class="text-muted-foreground hover:text-foreground hover:underline"
                          disabled={dismissing.isPending}
                          onClick={() => {
                            const shown = run();
                            if (shown) dismissing.mutate({ eventId: props.eventId, runId: shown.id, currentRunId: shown.id, newVersion: seenVersion(failed()) });
                          }}
                        >
                          Dismiss
                        </button>
                      </p>
                    )}
                  </Show>
                </>
              )}
            </Match>
            <Match when={run()?.status === "sending"}>
              <p class="mt-2 text-xs text-muted-foreground" role="status">Transcribing…</p>
            </Match>
            <Match when={true}>
              <div class="mt-2 flex flex-wrap items-center gap-2 text-xs">
                <Show when={run()?.error}>
                  {(error) => <p role="alert" class="basis-full text-destructive">{error()}</p>}
                </Show>
                <Show
                  when={canAsk()}
                  fallback={
                    <Show when={current().unavailable}>
                      {(reason) => <span class="text-muted-foreground">{reason()}.</span>}
                    </Show>
                  }
                >
                  <button type="button" class={SMALL_BUTTON} onClick={open}>
                    {run() ? "Try again" : "Transcribe"}
                    <span class="text-muted-foreground"> · about {current().estimate.credits.toLocaleString()} credits</span>
                  </button>
                </Show>
              </div>
            </Match>
          </Switch>

          <Show when={comparing()}>
            {(shown) => (
              <CompareTranscripts
                eventId={props.eventId}
                currentRunId={shown().run.id}
                newVersion={shown().newVersion}
                otherRunId={shown().other.id}
                otherIsNew={shown().isNew}
                currentLabel={columnLabel("Current", shown().run, shown().other)}
                otherLabel={columnLabel(shown().isNew ? "New" : "Previous", shown().other, shown().run)}
                playable={props.playable}
                onClose={() => setComparing(null)}
              />
            )}
          </Show>

          <Dialog
            class="max-w-[440px] max-sm:p-4"
            open={confirming()}
            onClose={() => showLists() ? backToTerms() : setOpenedFor(undefined)}
            title={dialogTitle()}
          >
            <Show when={showLists()}>
              <VocabularyLists picker={{ eventId: props.eventId, draft: draft(), onChange: setDraft, onBack: backToTerms }} />
            </Show>
            <div class="space-y-3 text-sm" hidden={showLists()}>
              <Show when={chargedBefore()}>
                <p role="alert" class="text-destructive">
                  An earlier attempt stopped while sending, so ElevenLabs may already have charged for it. Sending it again can charge a second time.
                </p>
              </Show>
              <Show when={regenerating()}>
                <p class="text-muted-foreground">The current transcript stays until you choose the new one.</p>
              </Show>
              <p class="text-muted-foreground">
                The audio<Show when={props.durationMs}>{(ms) => <> ({formatShortDuration(ms())})</>}</Show> goes to ElevenLabs Scribe.
              </p>
              <Show when={props.pixel}><p>Scribe will separate speakers automatically.</p></Show>
              <div class="space-y-1.5">
                <div class="flex items-center justify-between">
                  <label class="font-medium" for={`terms-${props.eventId}`}>Terms sent to Scribe</label>
                  <button type="button" class="text-xs text-primary hover:underline disabled:opacity-50" disabled={!draft() || request.isPending} onClick={() => setDraft("")}>Clear</button>
                </div>
                <textarea id={`terms-${props.eventId}`} rows={termRows()} placeholder="Names, topics or short phrases" class="block w-full rounded-md border border-border bg-background px-3 py-2 focus-visible:outline-primary"
                  aria-describedby={corrections().length ? `earlier-terms-${props.eventId}` : undefined}
                  spellcheck={false} disabled={request.isPending} value={draft()} onInput={e => setDraft(e.currentTarget.value)} />
                <p class="text-xs text-muted-foreground">One per line. Terms add 20% to the price.</p>
                <Show when={corrections().length}>
                  <p id={`earlier-terms-${props.eventId}`} class="text-xs text-muted-foreground [overflow-wrap:anywhere]">From earlier corrections with this contact · {corrections().join(", ")}</p>
                </Show>
                <button type="button" ref={listsButton} class="text-xs font-medium text-primary hover:underline disabled:opacity-50"
                  disabled={request.isPending} onClick={() => setShowLists(true)}>Vocabulary lists</button>
                <Show when={termError()}><p role="alert" class="text-xs text-destructive">{termError()}</p></Show>
              </div>
              <fieldset class="space-y-2">
                <legend class="sr-only">Audio</legend>
                <label class="flex items-start gap-2">
                  <input
                    type="radio"
                    name={`transcribe-audio-${props.eventId}`}
                    class="mt-1 accent-primary"
                    checked={preparation() === "original"}
                    onChange={() => setPreparation("original")}
                  />
                  <span>Original audio<span class="block text-xs text-muted-foreground">As recorded.</span></span>
                </label>
                <label class={`flex items-start gap-2 ${current().levellingUnavailable ? "opacity-60" : ""}`}>
                  <input
                    type="radio"
                    name={`transcribe-audio-${props.eventId}`}
                    class="mt-1 accent-primary"
                    aria-describedby={hintEventId() ? hintId() : undefined}
                    checked={preparation() === "levelled"}
                    disabled={current().levellingUnavailable !== null}
                    onChange={() => setPreparation("levelled")}
                  />
                  <span>
                    Level the volume
                    <span class="block text-xs text-muted-foreground">
                      {current().levellingUnavailable ?? "Lifts quieter speech. Can also lift background noise."}
                    </span>
                  </span>
                </label>
                <Show keyed when={hintEventId()}>
                  {(id) => <LevellingHint eventId={id} id={hintId()} />}
                </Show>
              </fieldset>
              <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1">
                <ModelChoice id={`transcribe-model-${props.eventId}`} engines={current().engines} chosen={engine()} onChoose={setEngine} />
                <Show when={!props.pixel}>
                  <dt class="text-muted-foreground"><label for={`speaker-limit-${props.eventId}`}>Speaker limit</label></dt>
                  <dd>
                    <select
                      id={`speaker-limit-${props.eventId}`}
                      class={SELECT}
                      disabled={request.isPending}
                      value={speakerLimit() ?? ""}
                      onChange={event => setSpeakerLimit(Number(event.currentTarget.value) || null)}
                    >
                      <option value="">Auto</option>
                      <For each={Array.from({ length: MAX_SCRIBE_SPEAKERS }, (_, i) => i + 1)}>
                        {limit => <option value={limit}>{limit}</option>}
                      </For>
                    </select>
                  </dd>
                </Show>
                <dt class="text-muted-foreground">Estimate</dt>
                <dd class="tabular-nums" aria-live="polite"><Show when={estimate()} fallback={termError() ? "Unavailable" : "Checking…"}>{value => <>about {value().credits.toLocaleString()} credits</>}</Show></dd>
                <dt class="text-muted-foreground">Left on your plan</dt>
                <dd class="tabular-nums">
                  {/* Its own boundary, so loading the balance leaves the card behind the dialog as it was. */}
                  <Suspense fallback="Checking…">
                    <Switch fallback="Checking…">
                      <Match when={plan.data?.balance}>{(balance) => balance().remaining.toLocaleString()}</Match>
                      <Match when={plan.data?.balanceError ?? plan.error?.message}>{(error) => <span class="text-destructive">{error()}</span>}</Match>
                    </Switch>
                  </Suspense>
                </dd>
              </dl>
              <Show when={short()}>
                <p role="alert" class="text-xs text-destructive">The plan does not have enough credits left for this recording.</p>
              </Show>
              <Show when={request.error}>
                {(error) => <p role="alert" class="text-xs text-destructive">{error().message}</p>}
              </Show>
              <div class="flex justify-end gap-2 pt-2">
                <button type="button" class={BUTTON} onClick={() => setOpenedFor(undefined)}>Cancel</button>
                <button
                  type="button"
                  class={PRIMARY_BUTTON}
                  disabled={!canSubmit()}
                  onClick={() => void confirm(current()).catch(() => {})}
                >
                  {submitLabel()}
                </button>
              </div>
            </div>
          </Dialog>
        </>
      )}
    </Show>
  );
}

function LevellingHint(props: { eventId: number; id: string }) {
  const [suggest, setSuggest] = createSignal(false);
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  void fetchLevellingSuggestion(props.eventId, controller.signal).then(setSuggest, () => setSuggest(false));
  return (
    <div id={props.id} class="pl-5 text-xs font-medium empty:hidden" role="status">
      <Show when={suggest()}>Some speech is much quieter. Levelling may help.</Show>
    </div>
  );
}
