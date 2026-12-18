import { For, createMemo } from "solid-js";
import { sourceLabel } from "@shared/sources";
import { readRecording, recordingAppLabel } from "@platforms/call-recordings/shared/recording";
import type { TimelineEvent } from "../../lib/types";
import RecordingCard from "./RecordingCard";
import { callSummary } from "../../lib/calls";
import SourceIcon from "../../components/SourceIcon";
import CallAudio from "./CallAudio";
import RecordingCaller from "./RecordingCaller";

interface Props {
  event: TimelineEvent;
  /** Possible calls for an ambiguous or cross-day recording. */
  linkedCalls?: readonly TimelineEvent[];
  isHighlighted?: boolean;
  onPersonClick?: (identifier: string, source: string, e: MouseEvent) => void;
  onOpenConversation?: (event: TimelineEvent) => void;
}

/** A recorded call: who, when, how long, and its audio. */
export default function CallRecordingCard(props: Props) {
  const recording = createMemo(() => readRecording(props.event.raw_data));
  const callLabel = () => {
    const app = recording()?.app;
    return app ? `${recordingAppLabel(app)} call` : "Call";
  };

  return (
    <RecordingCard event={props.event} isHighlighted={props.isHighlighted} label={callLabel()}>
      <RecordingCaller context="standalone" event={props.event} onPersonClick={props.onPersonClick} />

      <For each={props.linkedCalls ?? []}>
        {(call) => (
          <button
            type="button"
            class="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground hover:text-primary"
            title="Open the conversation this call belongs to"
            onClick={() => props.onOpenConversation?.(call)}
          >
            <SourceIcon source={call.source} class="w-3 h-3" />
            <span>
              {sourceLabel(call.source)} &bull; {callSummary(call)}
            </span>
          </button>
        )}
      </For>

      <CallAudio recording={props.event} />
    </RecordingCard>
  );
}
