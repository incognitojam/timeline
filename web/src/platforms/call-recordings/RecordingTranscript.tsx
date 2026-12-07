import { createSignal, For, Match, onCleanup, Show, Suspense, Switch } from "solid-js";
import type { RecordingTranscript as Transcript } from "../../lib/api";
import { useRecordingTranscript, useRequestTranscription, useTranscriptionStatus } from "../../lib/queries";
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

function TranscriptTurns(props: { turns: Turns; footer: string }) {
  const [expanded, setExpanded] = createSignal(false);
  const shown = () => (expanded() ? props.turns : props.turns.slice(0, PREVIEW_TURNS));
  return (
    <div class="mt-3 border-t border-border pt-2">
      <ol class="space-y-1.5" aria-label="Transcript">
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
      <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <Show when={props.turns.length > PREVIEW_TURNS}>
          <button type="button" class="hover:text-foreground hover:underline" onClick={() => setExpanded(!expanded())}>
            {expanded() ? "Show less" : `Show all ${props.turns.length} turns`}
          </button>
        </Show>
        <CopyTranscript turns={props.turns} />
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
                  turns={turns()}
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
