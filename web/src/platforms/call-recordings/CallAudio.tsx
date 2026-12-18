import { Show } from "solid-js";
import { formatTime } from "../../lib/format";
import { ROUTES } from "../../lib/routes";
import type { TimelineEvent } from "../../lib/types";
import RecordingPlayer from "./RecordingPlayer";

export default function CallAudio(props: { call?: TimelineEvent; recording: TimelineEvent }) {
  const start = () => formatTime(props.recording.timestamp);
  return (
    <>
      <Show when={props.call && start() && start() !== formatTime(props.call.timestamp)}>
        <p class="mt-1 text-xs text-muted-foreground">Recording starts at {start()}</p>
      </Show>
      <div class="flex flex-wrap items-center gap-x-3">
        <RecordingPlayer recording={props.recording} waveform />
        <a class="mt-2 py-1 text-xs font-medium text-primary hover:underline" href={`${ROUTES.RECORDINGS}?id=${props.recording.id}`}>
          Open recording →
        </a>
      </div>
    </>
  );
}
