import { createSignal, For, Match, onCleanup, Show, Suspense, Switch } from "solid-js";
import type { RecordingTranscript as Transcript, TranscriptSpeaker } from "../../lib/api";
import { useNameTranscriptSpeakers, useRecordingTranscript, useRequestTranscription, useTranscriptionStatus } from "../../lib/queries";
import { formatDuration } from "../../lib/format";
import Dialog from "../../ui/Dialog";

/** Turns shown before "Show all". */
const PREVIEW_TURNS = 6;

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

type Turns = NonNullable<NonNullable<Transcript["run"]>["turns"]>;

/** The whole transcript as plain text, one line per turn as the card shows it. */
export function transcriptText(turns: Turns): string {
  return turns.map((turn) => `${turn.time} ${turn.speaker}: ${turn.text}`).join("\n");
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

/**
 * The names after naming `speaker` as `name`. With two speakers, the other
 * becomes whichever of the owner and the one other person Timeline knows is
 * left, when it is unnamed or held the name just given.
 */
export function namesAfter(speakers: TranscriptSpeaker[], parties: Parties, speaker: TranscriptSpeaker, name: string): Record<string, string> {
  const names = currentNames(speakers);
  names[speaker.id] = name;
  const other = speakers.length === 2 ? speakers.find((each) => each.id !== speaker.id) : undefined;
  const counterparty = parties.allOthers && parties.others.length === 1 ? parties.others[0] : undefined;
  const self = parties.self ?? undefined;
  const rest = self !== undefined && name === self ? counterparty : counterparty !== undefined && name === counterparty ? self : undefined;
  if (other && rest !== undefined && (other.name === null || other.name === name)) names[other.id] = rest;
  return names;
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

/** "Speaker 1 is [You] [<counterparty>] [Someone else…]", with the speaker's first lines to tell who it is. */
function NameSpeaker(props: {
  speaker: TranscriptSpeaker;
  parties: Parties;
  onlyOne: boolean;
  pending: boolean;
  /** Saves the name; resolves true once saved. */
  onName: (name: string) => Promise<boolean>;
}) {
  const [typing, setTyping] = createSignal(false);
  const [typed, setTyped] = createSignal("");
  let someoneElse: HTMLButtonElement | undefined;
  let form: HTMLFormElement | undefined;
  // "You" is offered only when Timeline has the owner's name, so a pronoun is never stored as one.
  // Plain strings, so a refreshed transcript keeps the same buttons (and focus).
  const choices = () => [...(props.parties.self !== null ? [props.parties.self] : []), ...props.parties.others];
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
                  {name === props.parties.self ? "You" : name}
                </button>
              )}
            </For>
            <button type="button" ref={someoneElse} class={SMALL_BUTTON} disabled={props.pending} onClick={() => { setTyped(""); setTyping(true); }}>Someone else…</button>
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
  eventId: number;
  speakers: TranscriptSpeaker[];
  parties: Parties;
  renaming: boolean;
  onDone: () => void;
  /** Where focus goes once no question is left to answer. */
  onAnswered: () => void;
}) {
  const naming = useNameTranscriptSpeakers();
  let panel: HTMLDivElement | undefined;
  // Keyed by id, so a saved answer re-renders a question in place rather than replacing the focused button.
  const shownIds = () => (props.renaming ? props.speakers : props.speakers.filter((speaker) => speaker.name === null).slice(0, 1)).map((speaker) => speaker.id);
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
      await naming.mutateAsync({ eventId: props.eventId, names, previous: currentNames(props.speakers) });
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
                  onlyOne={props.speakers.length === 1}
                  pending={naming.isPending}
                  onName={(name) => save(namesAfter(props.speakers, props.parties, current(), name))}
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

function TranscriptTurns(props: { eventId: number; turns: Turns; speakers: TranscriptSpeaker[]; parties: Parties | null; footer: string }) {
  const [expanded, setExpanded] = createSignal(false);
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
            eventId={props.eventId}
            speakers={props.speakers}
            parties={parties()}
            renaming={renaming()}
            onDone={() => { setRenaming(false); focusFooter(); }}
            onAnswered={focusFooter}
          />
        )}
      </Show>
      {/* A long call scrolls inside the card rather than stretching the day. */}
      <ol
        class={`space-y-1.5 ${expanded() ? "mt-2 max-h-[32rem] overflow-y-auto pr-1" : "mt-2"}`}
        aria-label="Transcript"
        tabindex={expanded() ? 0 : undefined}
      >
        <For each={shown()}>
          {(turn) => (
            <li class="grid grid-cols-[auto_1fr] gap-x-2 text-sm">
              <span class="pt-0.5 font-mono text-xs text-muted-foreground">{turn.time}</span>
              <p class="min-w-0">
                <span class="text-xs font-medium text-muted-foreground">{turn.speaker}</span>
                <span class="block whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.text}</span>
              </p>
            </li>
          )}
        </For>
      </ol>
      <div data-transcript-footer class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <Show when={props.turns.length > PREVIEW_TURNS}>
          <button type="button" class="hover:text-foreground hover:underline" onClick={() => setExpanded(!expanded())}>
            {expanded() ? "Show less" : `Show all ${props.turns.length} turns`}
          </button>
        </Show>
        <CopyTranscript turns={props.turns} />
        <Show when={props.parties && anyNamed() && !renaming()}>
          <button type="button" ref={renameButton} class="hover:text-foreground hover:underline" onClick={startRenaming}>Rename speakers</button>
        </Show>
        <span>{props.footer}</span>
      </div>
    </div>
  );
}

/** The transcript of a recording, or what can be done to get one. */
export default function RecordingTranscript(props: { eventId: number; durationMs: number | null }) {
  const query = useRecordingTranscript(() => props.eventId);
  const request = useRequestTranscription();
  const [confirming, setConfirming] = createSignal(false);
  const plan = useTranscriptionStatus(confirming);

  const transcript = () => query.data;
  const run = () => transcript()?.run ?? null;
  const chargedBefore = () => transcript()?.possiblyCharged === true;
  /** The plan is known not to cover the estimate. The balance is read only once loaded, so this never suspends the card. */
  const short = () => {
    const remaining = plan.isSuccess ? plan.data?.balance?.remaining : undefined;
    const credits = transcript()?.estimate.credits;
    return remaining !== undefined && credits !== undefined && remaining < credits;
  };
  const canAsk = () => transcript()?.unavailable === null && (run() === null || run()?.canRetry === true);

  function open() {
    request.reset();
    setConfirming(true);
  }

  async function confirm(current: Transcript) {
    await request.mutateAsync({
      eventId: props.eventId,
      quote: current.estimate.quote,
      acceptPossibleCharge: chargedBefore(),
    });
    setConfirming(false);
  }

  return (
    <Show when={transcript()}>
      {(current) => (
        <>
          <Switch>
            <Match when={run()?.status === "done" && run()?.turns}>
              {(turns) => (
                <TranscriptTurns
                  eventId={props.eventId}
                  turns={turns()}
                  speakers={run()?.speakers ?? []}
                  parties={current().parties}
                  footer={`${engineLabel(run()?.engine ?? "")} · ${runDate(run()?.finishedAt ?? run()?.requestedAt ?? "")}`}
                />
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

          <Dialog
            open={confirming()}
            onClose={() => setConfirming(false)}
            title={chargedBefore() ? "Pay to transcribe again?" : "Transcribe this recording?"}
          >
            <div class="space-y-3 text-sm">
              <Show when={chargedBefore()}>
                <p role="alert" class="text-destructive">
                  An earlier attempt stopped while sending, so ElevenLabs may already have charged for it. Sending it again can charge a second time.
                </p>
              </Show>
              <p class="text-muted-foreground">
                The audio<Show when={props.durationMs}>{(ms) => <> ({formatDuration(ms())})</>}</Show> goes to ElevenLabs Scribe.
                <Show when={current().estimate.withKeyterms}> The names of the people on the call go with it, so Scribe spells them right.</Show>
              </p>
              <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                <dt class="text-muted-foreground">Estimate</dt>
                <dd class="tabular-nums">about {current().estimate.credits.toLocaleString()} credits</dd>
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
                <button type="button" class={BUTTON} onClick={() => setConfirming(false)}>Cancel</button>
                <button
                  type="button"
                  class={PRIMARY_BUTTON}
                  disabled={request.isPending || short()}
                  onClick={() => void confirm(current()).catch(() => {})}
                >
                  {request.isPending ? "Sending…" : chargedBefore() ? "Pay again" : "Transcribe"}
                </button>
              </div>
            </div>
          </Dialog>
        </>
      )}
    </Show>
  );
}
