import { ErrorBoundary, onMount, Suspense } from "solid-js";
import RecordingTranscript from "../call-recordings/RecordingTranscript";
import { formatShortDuration, formatTime } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";

export default function PixelRecordingCard(props: {
  event: Pick<TimelineEvent, "id" | "timestamp" | "duration_ms">;
  highlighted?: boolean;
}) {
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
      <ErrorBoundary fallback={<p>Transcript unavailable</p>}>
        <Suspense fallback={<p>Loading transcript…</p>}>
          <RecordingTranscript
            eventId={props.event.id}
            durationMs={props.event.duration_ms}
            playable
            pixel
            seek={(seconds) => {
              if (!audio) return;
              audio.currentTime = seconds;
              void audio.play().catch(() => audio?.focus());
            }}
          />
        </Suspense>
      </ErrorBoundary>
    </article>
  );
}
