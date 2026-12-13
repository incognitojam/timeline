import { passages } from "@platforms/pixel-recorder/shared/transcript";
import { For, ErrorBoundary, onMount } from "solid-js";
import { formatShortDuration, formatTime } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";

export default function PixelRecordingCard(props: {
  event: Pick<TimelineEvent, "id" | "timestamp" | "duration_ms" | "raw_data">;
  highlighted?: boolean;
}) {
  const cues = () => {
    const value = JSON.parse(props.event.raw_data)?.words;
    if (!Array.isArray(value) || !value.length || !value.every((cue) => Number.isFinite(cue?.start) && typeof cue.text === "string")) {
      throw new Error("Invalid transcript");
    }
    return passages(value);
  };
  let audio: HTMLAudioElement | undefined;
  onMount(() => {
    if (audio) audio.src = `/api/call-recordings/${props.event.id}/audio`;
  });
  return (
    <article class="rounded-lg border bg-card p-3 space-y-2" classList={{ "ring-2 ring-primary": props.highlighted }}>
      <header class="flex gap-2 items-baseline">
        <strong>Pixel Recorder</strong>
        <span class="text-xs text-muted-foreground">
          {formatTime(props.event.timestamp)} · {formatShortDuration(props.event.duration_ms ?? 0)}
        </span>
      </header>
      <audio ref={audio} controls preload="none" class="w-full max-w-md h-8" />
      <details>
        <summary class="cursor-pointer text-sm font-medium">Google transcript</summary>
        <div class="max-h-72 overflow-auto mt-2">
          <ErrorBoundary fallback={<p>Transcript unavailable</p>}>
            <For each={cues()}>
              {(cue) => (
                <button
                  type="button"
                  class="flex gap-3 w-full p-1 text-left text-sm hover:bg-muted rounded-md"
                  onClick={() => {
                    if (!audio) return;
                    audio.currentTime = cue.start / 1000;
                    void audio.play().catch(() => audio?.focus());
                  }}
                >
                  <span class="text-muted-foreground tabular-nums">
                    {Math.floor(cue.start / 60000)}:{String(Math.floor(cue.start / 1000) % 60).padStart(2, "0")}
                  </span>
                  {cue.text}
                </button>
              )}
            </For>
          </ErrorBoundary>
        </div>
      </details>
    </article>
  );
}
