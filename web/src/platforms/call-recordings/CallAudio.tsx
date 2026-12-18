import { Show, Suspense } from "solid-js";
import { readRecording } from "@platforms/call-recordings/shared/recording";
import { formatTime } from "../../lib/format";
import type { TimelineEvent } from "../../lib/types";
import RecordingPlayer from "./RecordingPlayer";
import RecordingTranscript from "./RecordingTranscript";

export default function CallAudio(props: { call?: TimelineEvent; recording: TimelineEvent; compact?: boolean }) {
  const start = () => formatTime(props.recording.timestamp);
  return (
    <>
      <Show when={props.call && start() && start() !== formatTime(props.call.timestamp)}>
        <p class="mt-1 text-xs text-muted-foreground">Recording starts at {start()}</p>
      </Show>
      <RecordingPlayer recording={props.recording} waveform="on-demand" />
      {/* Loading the transcript must never suspend the surrounding timeline or conversation. */}
      <Suspense>
        <RecordingTranscript
          eventId={props.recording.id}
          durationMs={props.recording.duration_ms}
          playable={readRecording(props.recording.raw_data)?.playable === true}
          compact={props.compact}
        />
      </Suspense>
    </>
  );
}
