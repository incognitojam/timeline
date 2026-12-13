import { For, Show, Suspense, createMemo } from "solid-js";
import { sourceLabel } from "@shared/sources";
import { readRecording, recordingAppLabel } from "@platforms/call-recordings/shared/recording";
import type { TimelineEvent } from "../../lib/types";
import RecordingCard from "./RecordingCard";
import { extractIdentifiers, getResolvedNameOr } from "../../lib/identities";
import { callSummary } from "../../lib/calls";
import SourceIcon from "../../components/SourceIcon";
import RecordingPlayer from "./RecordingPlayer";
import RecordingTranscript from "./RecordingTranscript";

interface Props {
  event: TimelineEvent;
  /** Call events this recording recorded, shown here instead of on their own. */
  linkedCalls?: readonly TimelineEvent[];
  isHighlighted?: boolean;
  onPersonClick?: (identifier: string, source: string, e: MouseEvent) => void;
  onOpenConversation?: (event: TimelineEvent) => void;
}

/** A recorded call: who, when, how long, and its audio. */
export default function CallRecordingCard(props: Props) {
  const recording = createMemo(() => readRecording(props.event.raw_data));
  /**
   * A recording with a number holds just that caller. One placed by its call
   * holds that call's people, the owner included, so its title names it instead.
   */
  const counterparty = () => {
    const people = extractIdentifiers([props.event]);
    return people.length === 1 ? (people[0] ?? null) : null;
  };
  const name = () => getResolvedNameOr(counterparty(), props.event.title ?? "Unknown caller");
  const callLabel = () => {
    const app = recording()?.app;
    return app ? `${recordingAppLabel(app)} call` : "Call";
  };

  return (
    <RecordingCard event={props.event} isHighlighted={props.isHighlighted} label={callLabel()}>
      <Show
        when={counterparty()}
        fallback={<p class="text-sm font-medium truncate">{name()}</p>}
      >
        {(identifier) => (
          <button
            type="button"
            class="text-sm font-medium truncate hover:text-primary hover:underline text-left block"
            onClick={(e) => props.onPersonClick?.(identifier(), props.event.source, e)}
          >
            {name()}
          </button>
        )}
      </Show>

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

      <RecordingPlayer recording={props.event} />

      {/* Its own boundary, so loading a transcript never suspends the timeline around it. */}
      <Suspense>
        <RecordingTranscript eventId={props.event.id} durationMs={props.event.duration_ms} playable={recording()?.playable === true} />
      </Suspense>
    </RecordingCard>
  );
}
