import { createSignal, For, onMount, Show, Suspense } from "solid-js";
import type { ComparedTurn, SeenVersion, TranscriptComparison } from "../../lib/api";
import { useChooseTranscript, useTranscriptComparison } from "../../lib/queries";
import Dialog from "../../ui/Dialog";
import { IconPause, IconPlayArrow } from "../../ui/icons";

/** Stretches shown before "Show them". */
const FIRST_STRETCHES = 3;

const PRIMARY_BUTTON =
  "rounded-sm bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground transition-colors enabled:hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const BUTTON =
  "rounded-sm px-3 py-1.5 text-sm text-muted-foreground transition-colors enabled:hover:bg-accent enabled:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

type Stretch = TranscriptComparison["stretches"][number];

function words(count: number | null): string {
  return count === 1 ? "1 word" : `${(count ?? 0).toLocaleString()} words`;
}

function speakers(comparison: TranscriptComparison): string {
  const a = comparison.current.speakerCount;
  const b = comparison.other.speakerCount;
  if (!a && !b) return "neither version labels speakers";
  if (!a || !b) {
    const count = a || b;
    return `only the ${a ? "current" : "other"} version labels speakers (${count})`;
  }
  if (comparison.current.speakerLimit !== comparison.other.speakerLimit) {
    const result = (run: TranscriptComparison["current"]) =>
      `${run.speakerCount} ${run.speakerCount === 1 ? "speaker" : "speakers"} (${run.speakerLimit == null ? "auto" : `limit ${run.speakerLimit}`})`;
    return `${result(comparison.current)} now and ${result(comparison.other)} in the other`;
  }
  if (a === b) return a === 1 ? "both found 1 speaker" : `both found ${a} speakers`;
  return `${a} and ${b} speakers`;
}

/** The stretches that differ most, in time order, and the rest. */
function split(stretches: Stretch[]): { first: Stretch[]; rest: number } {
  const most = [...stretches].sort((a, b) => b.changed - a.changed || a.start - b.start).slice(0, FIRST_STRETCHES);
  return { first: stretches.filter((stretch) => most.includes(stretch)), rest: stretches.length - most.length };
}

function Turns(props: { turns: ComparedTurn[] }) {
  return (
    <Show when={props.turns.length > 0} fallback={<p class="italic text-muted-foreground">No words</p>}>
      <For each={props.turns}>
        {(turn) => (
          <p class="[overflow-wrap:anywhere] [&+&]:mt-1.5">
            <span class="block text-xs text-muted-foreground">{turn.speaker}</span>
            <For each={turn.parts}>
              {(part) => (part.changed ? <mark class="rounded-xs bg-primary/15 px-px text-inherit">{part.text}</mark> : part.text)}
            </For>
          </p>
        )}
      </For>
    </Show>
  );
}

/**
 * Two versions of a recording's transcript where they differ most, side by
 * side, each stretch playable, and the choice between them. Choosing sends
 * nothing to ElevenLabs.
 */
export default function CompareTranscripts(props: {
  eventId: number;
  currentRunId: number;
  /** The new version the card showed, or null, so a choice from a stale card is refused. */
  newVersion: SeenVersion | null;
  otherRunId: number;
  /** The other version is new: "Keep current" settles the offer of it. */
  otherIsNew: boolean;
  currentLabel: string;
  otherLabel: string;
  playable: boolean;
  onClose: () => void;
}) {
  const comparison = useTranscriptComparison(() => props.eventId, () => props.currentRunId, () => props.otherRunId);
  const choosing = useChooseTranscript();
  const [all, setAll] = createSignal(false);
  const [keepNames, setKeepNames] = createSignal<boolean>();
  // A single speaker in one version might represent several voices in the other.
  const carryNames = (data: TranscriptComparison) => keepNames() ??
    (data.current.speakerLimit === undefined || (data.current.speakerLimit === data.other.speakerLimit && data.current.speakerCount === data.other.speakerCount));
  const [playing, setPlaying] = createSignal<number | null>(null);
  const [audioFailed, setAudioFailed] = createSignal(false);
  let audio: HTMLAudioElement | undefined;
  let stopAt = 0;

  function toggle(stretch: Stretch) {
    if (!audio) return;
    if (playing() === stretch.start) {
      audio.pause();
      return;
    }
    audio.currentTime = stretch.start;
    stopAt = stretch.end;
    setPlaying(stretch.start);
    audio.play().catch(() => setPlaying(null));
  }

  /** The names to give the other version, as the owner left the choice. */
  function names(runId: number): { names: Record<string, string>; namesFrom: Record<string, string> } | undefined {
    const data = comparison.data;
    if (!data || runId !== props.otherRunId || !carryNames(data) || data.carriedNames.length === 0) return undefined;
    return { names: Object.fromEntries(data.carriedNames.map((each) => [each.speakerId, each.name])), namesFrom: data.currentNames };
  }

  async function choose(runId: number) {
    try {
      await choosing.mutateAsync({ eventId: props.eventId, runId, currentRunId: props.currentRunId, newVersion: props.newVersion, names: names(runId) });
      props.onClose();
    } catch {
      // Shown from choosing.error.
    }
  }

  return (
    <Dialog open onClose={props.onClose} title="Compare transcripts" class="max-w-[640px]">
      <Show when={props.playable}>
        <audio
          ref={(el) => {
            audio = el;
            // As in RecordingPlayer: Chromium refuses a source set while the element is still in Solid's template.
            onMount(() => el.setAttribute("src", `/api/call-recordings/${props.eventId}/audio`));
          }}
          preload="none"
          class="hidden"
          onTimeUpdate={(event) => { if (event.currentTarget.currentTime >= stopAt) event.currentTarget.pause(); }}
          onPause={() => setPlaying(null)}
          onError={() => { setPlaying(null); setAudioFailed(true); }}
        />
      </Show>
      <Suspense fallback={<p class="text-sm text-muted-foreground" role="status">Comparing…</p>}>
        <Show when={comparison.error}>{(error) => <p role="alert" class="text-sm text-destructive">{error().message}</p>}</Show>
        <Show when={comparison.data}>
          {(data) => (
            <div class="space-y-3 text-sm">
              <p class="text-muted-foreground">
                <Show when={data().stretches.length > 0} fallback="The two versions have the same words. ">
                  {data().stretches.every(stretch => !stretch.changed) ? "The words match, but the speakers differ. " : "Where the two differ most. "}
                </Show>
                {words(data().current.words)} now, {words(data().other.words)} in the other; {speakers(data())}.
              </p>
              <Show when={audioFailed()}>
                <p role="alert" class="text-xs text-destructive">The recording's audio didn't load, so the stretches can't be played.</p>
              </Show>
              <Show when={data().stretches.length > 0}>
                <div class="grid grid-cols-2 overflow-hidden rounded-md border border-border">
                  <p class="border-b border-border px-2.5 py-1.5 text-xs text-muted-foreground">{props.currentLabel}</p>
                  <p class="border-b border-l border-border px-2.5 py-1.5 text-xs text-muted-foreground">{props.otherLabel}</p>
                  <For each={all() ? data().stretches : split(data().stretches).first}>
                    {(stretch) => (
                      <>
                        <div class="col-span-2 flex items-center gap-2 border-b border-border bg-card px-2.5 py-1 text-xs text-muted-foreground">
                          <Show when={props.playable && !audioFailed()}>
                            <button
                              type="button"
                              class="rounded-full p-0.5 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              aria-label={`${playing() === stretch.start ? "Pause" : "Play"} ${stretch.from} to ${stretch.to}`}
                              onClick={() => toggle(stretch)}
                            >
                              <Show when={playing() === stretch.start} fallback={<IconPlayArrow class="size-4" />}><IconPause class="size-4" /></Show>
                            </button>
                          </Show>
                          <span class="font-mono">{stretch.from} – {stretch.to}</span>
                        </div>
                        <div class="border-b border-border px-2.5 py-2"><Turns turns={stretch.current} /></div>
                        <div class="border-b border-l border-border px-2.5 py-2"><Turns turns={stretch.other} /></div>
                      </>
                    )}
                  </For>
                </div>
                <Show when={!all() && split(data().stretches).rest > 0}>
                  <p class="text-xs text-muted-foreground">
                    {split(data().stretches).rest === 1 ? "1 more stretch differs." : `${split(data().stretches).rest} more stretches differ.`}{" "}
                    <button type="button" class="text-foreground hover:underline" onClick={() => setAll(true)}>Show them</button>
                  </p>
                </Show>
              </Show>
              <Show when={data().carriedNames.length > 0}>
                <label class="flex items-start gap-2 text-xs text-muted-foreground">
                  <input type="checkbox" class="mt-0.5 accent-primary" checked={carryNames(data())} onChange={(event) => setKeepNames(event.currentTarget.checked)} />
                  <span>
                    Keep the names, by who was talking at the same time:{" "}
                    {data().carriedNames.map((each) => `${each.label} as ${each.name}`).join(", ")}.
                  </span>
                </label>
              </Show>
              <Show when={choosing.error}>{(error) => <p role="alert" class="text-xs text-destructive">{error().message}</p>}</Show>
              <div class="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  class={BUTTON}
                  disabled={choosing.isPending}
                  onClick={() => (props.otherIsNew ? void choose(props.currentRunId) : props.onClose())}
                >
                  Keep current
                </button>
                <button type="button" class={PRIMARY_BUTTON} disabled={choosing.isPending} onClick={() => void choose(props.otherRunId)}>
                  {props.otherIsNew ? "Use new version" : "Use previous version"}
                </button>
              </div>
            </div>
          )}
        </Show>
      </Suspense>
    </Dialog>
  );
}
