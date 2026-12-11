import { useNavigate, useParams } from "@solidjs/router";
import { isCallEventType } from "@platforms/call-recordings/shared/calls";
import { sourceLabel } from "@shared/sources";
import { useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, For, type JSX, Show, Suspense } from "solid-js";
import type { Attachment, ConversationResponse } from "../lib/api";
import { callSummary } from "../lib/calls";
import { computeSenderHeaderIds, reverseEventsChronologically } from "../lib/conversation";
import { createMessageScroller } from "../lib/createMessageScroller";
import { formatTime } from "../lib/format";
import { navigateToIdentity, populateCacheFromParticipants } from "../lib/identities";
import { queryOptions } from "../lib/queries";
import { APP_NAME, buildContactsUrl, safeDecode } from "../lib/routes";
import { getSourceColorStyle } from "../lib/source-styles";
import type { TimelineEvent } from "../lib/types";
import RecordingPlayer from "../platforms/call-recordings/RecordingPlayer";
import RecordingTranscript from "../platforms/call-recordings/RecordingTranscript";
import { readRecording } from "@platforms/call-recordings/shared/recording";
import { IconChevronLeft, IconPhone } from "../ui/icons";
import { ConversationMessage } from "./conversation/ConversationMessage";
import { ConversationTranscript } from "./conversation/ConversationTranscript";

const PAGE_SIZE = 50;

function SourceBadge(props: { source: string }) {
  return (
    <span class="text-xs px-1.5 py-0.5 rounded source-badge whitespace-nowrap" style={getSourceColorStyle(props.source)}>
      {sourceLabel(props.source)}
    </span>
  );
}

/** A call as a centred line, with each of its recordings and transcripts under it. */
function CallLine(props: { event: TimelineEvent; recordings: readonly TimelineEvent[]; sourceBadge: boolean }): JSX.Element {
  return (
    <div id={`event-${props.event.id}`} class="my-3 flex flex-col items-center gap-1">
      <p class="flex items-center gap-2 text-sm text-muted-foreground">
        <Show when={props.sourceBadge}>
          <SourceBadge source={props.event.source} />
        </Show>
        <IconPhone class="size-4 shrink-0" aria-hidden />
        <span>{callSummary(props.event)}</span>
        <span class="font-mono text-xs">{formatTime(props.event.timestamp)}</span>
      </p>
      <For each={props.recordings}>
        {(recording) => (
          <div class="w-full max-w-xl rounded-lg bg-card px-3 pb-3 pt-1">
            <RecordingPlayer recording={recording} />
            {/* Its own boundary, so loading a transcript never suspends the stream. */}
            <Suspense>
              <RecordingTranscript eventId={recording.id} durationMs={recording.duration_ms} playable={readRecording(recording.raw_data)?.playable === true} />
            </Suspense>
          </div>
        )}
      </For>
    </div>
  );
}

/** One contact's Google Messages texts and phone calls, in one stream. */
export default function PersonConversationView() {
  const queryClient = useQueryClient();
  const params = useParams();
  const navigate = useNavigate();
  const key = () => safeDecode(params.key || "");
  const contactId = () => /^contact:(\d+)$/.exec(key())?.[1] ?? null;
  const [title, setTitle] = createSignal<string | null>(null);
  const [attachments, setAttachments] = createSignal<Record<string, Attachment[]>>({});
  const [callRecordings, setCallRecordings] = createSignal<Record<string, TimelineEvent[]>>({});

  createEffect(() => {
    document.title = `${title() ?? "Conversation"} · ${APP_NAME}`;
  });

  /** Fetches a page and keeps its side data, unless the page has moved on to another person meanwhile. */
  const loadPage = async (order: "asc" | "desc", cursor?: string): Promise<ConversationResponse> => {
    const requested = key();
    const data = await queryClient.fetchQuery(queryOptions.personConversationPage({ key: requested, limit: PAGE_SIZE, cursor, order }));
    if (requested === key()) {
      setTitle(data.title);
      populateCacheFromParticipants(data.participants);
      setAttachments((prev) => ({ ...prev, ...(data.attachments ?? {}) }));
      setCallRecordings((prev) => ({ ...prev, ...(data.callRecordings ?? {}) }));
    }
    return data;
  };

  const scroller = createMessageScroller<TimelineEvent>({
    origin: "bottom",
    key,
    loadInitial: async () => {
      setTitle(null);
      setAttachments({});
      setCallRecordings({});
      const data = await loadPage("desc");
      return {
        items: reverseEventsChronologically(data.events),
        hasBefore: !!data.nextCursor,
        hasAfter: false,
        beforeCursor: data.nextCursor,
        afterCursor: null,
      };
    },
    loadBefore: async (cursor) => {
      const data = await loadPage("desc", cursor);
      return { items: reverseEventsChronologically(data.events), hasMore: !!data.nextCursor, nextCursor: data.nextCursor };
    },
    loadAfter: async (cursor) => {
      const data = await loadPage("asc", cursor);
      return { items: data.events, hasMore: !!data.nextCursor, nextCursor: data.nextCursor };
    },
    onInitialLoad: (s) => s.scrollToEnd(),
    messageElementId: (id) => `event-${id}`,
  });

  /** Items whose source differs from the item before them: each carries the badge, as a new sender carries a name. */
  const sourceChangeIds = createMemo(() => {
    const ids = new Set<number>();
    let previous: string | null = null;
    for (const event of scroller.items()) {
      if (event.source !== previous) ids.add(event.id);
      previous = event.source;
    }
    return ids;
  });

  /** A call line breaks a sender's run, so the text after it names its sender again. */
  const senderHeaderIds = createMemo(() => {
    const events = scroller.items();
    const forced = new Set(sourceChangeIds());
    events.forEach((event, i) => {
      const previous = events[i - 1];
      if (previous && isCallEventType(previous.type)) forced.add(event.id);
    });
    return computeSenderHeaderIds(events, forced);
  });

  const handlePersonClick = (identifier: string, e: MouseEvent) => {
    e.stopPropagation();
    void navigateToIdentity(navigate, identifier);
  };

  return (
    <div class="relative h-full flex flex-col min-w-0">
      <div class="border-b border-border bg-card px-2 py-1 md:px-4 md:py-3 flex items-center gap-1 md:gap-3">
        <Show when={contactId()}>
          {(id) => (
            <a
              href={buildContactsUrl({ id: Number(id()) })}
              class="inline-flex size-11 md:size-auto md:p-1 items-center justify-center rounded hover:bg-accent text-muted-foreground shrink-0"
              title="Back to contact"
              aria-label="Back to contact"
            >
              <IconChevronLeft class="w-5 h-5" />
            </a>
          )}
        </Show>
        <div class="min-w-0">
          <h2 class="font-display font-medium truncate">{title() ?? "Conversation"}</h2>
          <p class="text-sm text-muted-foreground">
            Google Messages texts and phone calls. Texts from phone backups are not included yet.
          </p>
        </div>
      </div>

      <div
        ref={scroller.viewportRef}
        class="relative flex flex-1 flex-col-reverse overflow-auto"
        style={{ "overflow-anchor": scroller.isLoadingBefore() ? "none" : undefined }}
      >
        <div class="min-h-full shrink-0">
          <Show when={scroller.error()}>
            <div role="alert" class="text-center py-8 px-4 text-red-500">Error: {scroller.error()}</div>
          </Show>

          <Show when={scroller.isLoading()}>
            <div role="status" class="text-center py-8 px-4 text-muted-foreground">Loading conversation...</div>
          </Show>

          <Show when={!scroller.isLoading() && scroller.items().length > 0}>
            <div ref={scroller.topSentinelRef} class="h-1" />
            <Show when={scroller.isLoadingBefore()}>
              <div class="text-center py-2 px-4 text-muted-foreground text-sm">Loading older messages...</div>
            </Show>
            <Show when={!scroller.hasBefore() && !scroller.isLoadingBefore()}>
              <div class="text-center py-2 px-4 text-muted-foreground text-sm">Beginning of conversation</div>
            </Show>

            <ConversationTranscript
              events={scroller.items()}
              density="full"
              renderMessage={(event) => (
                <Show
                  when={isCallEventType(event.type)}
                  fallback={
                    <ConversationMessage
                      event={event}
                      conversationSource={event.source}
                      attachments={attachments()[String(event.id)] ?? []}
                      showSenderHeader={senderHeaderIds().has(event.id)}
                      sourceBadge={sourceChangeIds().has(event.id)}
                      density="full"
                      highlighted={false}
                      onPersonClick={handlePersonClick}
                      onReplyJump={() => false}
                    />
                  }
                >
                  <CallLine
                    event={event}
                    recordings={callRecordings()[String(event.id)] ?? []}
                    sourceBadge={sourceChangeIds().has(event.id)}
                  />
                </Show>
              )}
            />
            <div ref={scroller.bottomSentinelRef} class="h-1" />
          </Show>

          <Show when={!scroller.isLoading() && scroller.items().length === 0 && !scroller.error()}>
            <div class="text-center py-8 px-4 text-muted-foreground">No texts or calls found</div>
          </Show>
        </div>
      </div>
    </div>
  );
}
