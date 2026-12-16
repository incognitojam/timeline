import { ErrorBoundary, Suspense } from "solid-js";
import RecordingTranscript from "../call-recordings/RecordingTranscript";
import RecordingContacts from "../call-recordings/RecordingContacts";
import RecordingCard from "../call-recordings/RecordingCard";
import RecordingPlayer from "../call-recordings/RecordingPlayer";
import type { TimelineEvent } from "../../lib/types";

export default function PixelRecordingCard(props: {
  event: TimelineEvent;
  highlighted?: boolean;
}) {
  let seek: (seconds: number) => void;
  return (
    <RecordingCard event={props.event} isHighlighted={props.highlighted}>
      <RecordingContacts event={props.event} />
      <RecordingPlayer recording={props.event} playable onSeekReady={(play) => { seek = play; }} />
      <ErrorBoundary fallback={<p class="mt-1 text-xs text-muted-foreground">Transcript unavailable</p>}>
        <Suspense>
          <RecordingTranscript
            eventId={props.event.id}
            durationMs={props.event.duration_ms}
            playable
            pixel
            seek={(seconds) => seek(seconds)}
          />
        </Suspense>
      </ErrorBoundary>
    </RecordingCard>
  );
}
