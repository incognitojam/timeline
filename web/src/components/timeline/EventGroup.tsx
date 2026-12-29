import TransactionCard from "./TransactionCard";
import { pixelRecorderMeta } from "@platforms/pixel-recorder/meta";
import { Show, For, Match, Switch, createSignal, createEffect, createMemo } from "solid-js";
import type { Attachment } from "../../lib/api";
import type { TimelineEvent } from "../../lib/types";
import { SOCIAL_SOURCES } from "@shared/grouping";
import type { DayGroup } from "./aiProjectGroups";
import AIProjectCard from "./AIProjectCard";
import { recordingContacts } from "@shared/recording-contacts";
import { sourceLabel } from "@shared/sources";
import SocialConversationCard from "./SocialConversationCard";
import TimelineEventCard from "./TimelineEventCard";
import TransportCard from "./TransportCard";
import JournalCard from "./JournalCard";
import RecallCard from "../../platforms/recall/RecallCard";
import RecallSessionCard from "../../platforms/recall/RecallSessionCard";
import CallAudio from "../../platforms/call-recordings/CallAudio";
import RecordingCaller from "../../platforms/call-recordings/RecordingCaller";
import CallRecordingCard from "../../platforms/call-recordings/CallRecordingCard";
import PixelRecordingCard from "../../platforms/pixel-recorder/PixelRecordingCard";
import { callRecordingsMeta } from "@platforms/call-recordings/meta";
import DriveCard from "../../platforms/comma/DriveCard";
import ExerciseCard from "../../platforms/google/health/ExerciseCard";
import SleepCard from "../../platforms/google/health/SleepCard";
import CheckinCard from "../../platforms/swarm/CheckinCard";
import { DayProjectIcon } from "../../platforms/t3code/T3ProjectIcon";
import JellyfinPlays from "../../platforms/jellyfin/JellyfinPlays";
import { isJellyfin, totalQualifier } from "@platforms/jellyfin/shared/plays";
import { isSleepEvent } from "../../platforms/google/health/sleep";
import { getSourceColorStyle } from "../../lib/source-styles";
import SourceIcon from "../SourceIcon";
import { getSenderLabel, getDisplayName, getResolvedIdentity, getResolvedNameOr, extractIdentifiers } from "../../lib/identities";
import { getSessionAlbumArts, getEventAlbumArt, isSpotifyEvent } from "../../platforms/spotify/art";
import { formatDuration, formatTime } from "../../lib/format";
import { callSummary } from "../../lib/calls";
import { getConversationContent } from "../../lib/conversation";
import { discordMentionsToPlainText } from "../../platforms/discord/mentions";
import { viewerTimeZone } from "../../platforms/discord/timestamps";
import { IconChevronDown, IconGridView } from "../../ui/icons";

const discordUserResolver = (id: string) => getResolvedIdentity(`discord:${id}`)?.name ?? null;

interface Props {
  group: DayGroup;
  highlightEventId?: number;
  defaultExpanded?: boolean;
  trackImageMap?: Map<string, string>;
  attachmentsByEvent?: Record<number, Attachment[]>;
  recordings?: readonly TimelineEvent[];
  /** Possible calls for an ambiguous or cross-day recording. */
  linkedCalls?: readonly TimelineEvent[];
  onOpenConversation?: (event: TimelineEvent) => void;
  onOpenInWorkspace?: (event: TimelineEvent) => void;
  onPersonClick?: (name: string, source: string, e: MouseEvent) => void;
  onExpandedChange?: (groupId: string, expanded: boolean) => void;
  setEventRef?: (eventId: number, el: HTMLDivElement) => void;
  onEditEvent?: (event: TimelineEvent) => void;
  onDeleteEvent?: (event: TimelineEvent) => void;
  onToggleJournal?: () => void;
}

// Format time range
function formatTimeRange(start: string | null, end: TimelineEvent["end_timestamp"]): string {
  if (!start) return "";
  const startTime = formatTime(start);
  if (!end || start === end) return startTime;
  const endTime = formatTime(end);
  // Collapse when the formatted labels match (check-ins seconds apart share a
  // HH:MM), not just when the raw timestamps are identical.
  if (startTime === endTime) return startTime;
  return `${startTime} - ${endTime}`;
}

/** Renders a grid of 1-4 album art images */
function AlbumArtGrid(props: { urls: string[] }) {
  return (
    <Show when={props.urls.length > 0}>
      <div
        class="shrink-0 rounded-sm overflow-hidden"
        style={{
          width: "44px",
          height: "44px",
          display: "grid",
          "grid-template-columns": props.urls.length === 1 ? "1fr" : "1fr 1fr",
          "grid-template-rows": props.urls.length <= 2 ? "1fr" : "1fr 1fr",
        }}
      >
        <For each={props.urls.slice(0, 4)}>
          {(url) => (
            <img
              src={url}
              alt=""
              class="w-full h-full object-cover"
              loading="lazy"
            />
          )}
        </For>
        {/* Fill empty cells in 2x2 grid when we have 3 images */}
        <Show when={props.urls.length === 3}>
          <div class="w-full h-full bg-muted" />
        </Show>
      </div>
    </Show>
  );
}

/** Picks the card a lone event renders as; most sources use the generic one. */
function SingleEventCard(props: Props & { event: TimelineEvent }) {
  const isHighlighted = () => props.event.id === props.highlightEventId;
  return (
    <div id={`event-${props.event.id}`} ref={(el) => props.setEventRef?.(props.event.id, el)}>
      <Switch
        fallback={
          <TimelineEventCard
            event={props.event}
            isHighlighted={isHighlighted()}
            trackImageMap={props.trackImageMap}
            onOpenConversation={props.onOpenConversation}
            onPersonClick={props.onPersonClick}
            onEditEvent={props.onEditEvent}
            onDeleteEvent={props.onDeleteEvent}
          />
        }
      >
        <Match when={["bank", "monzo", "amex"].includes(props.event.source)}>
          <TransactionCard event={props.event} isHighlighted={isHighlighted()} onPersonClick={props.onPersonClick} />
        </Match>
        <Match when={props.event.source === "comma" && props.event.type === "drive"}>
          <DriveCard event={props.event} isHighlighted={isHighlighted()} />
        </Match>
        <Match when={props.event.source === "google-health" && props.event.type === "exercise"}>
          <ExerciseCard event={props.event} isHighlighted={isHighlighted()} />
        </Match>
        <Match when={isSleepEvent(props.event)}>
          <SleepCard event={props.event} isHighlighted={isHighlighted()} />
        </Match>
        <Match when={props.event.type.startsWith("transport:")}>
          <TransportCard
            event={props.event}
            isHighlighted={isHighlighted()}
            onEditEvent={props.onEditEvent}
            onDeleteEvent={props.onDeleteEvent}
          />
        </Match>
        <Match when={props.event.source === pixelRecorderMeta.id}>
          <PixelRecordingCard event={props.event} highlighted={isHighlighted()} />
        </Match>
        <Match when={props.event.source === callRecordingsMeta.id}>
          <CallRecordingCard
            event={props.event}
            linkedCalls={props.linkedCalls}
            isHighlighted={isHighlighted()}
            onPersonClick={props.onPersonClick}
            onOpenConversation={props.onOpenConversation}
          />
        </Match>
        <Match when={props.event.source === "recall"}>
          <RecallCard
            event={props.event}
            attachment={props.attachmentsByEvent?.[props.event.id]?.[0]}
            isHighlighted={isHighlighted()}
          />
        </Match>
      </Switch>
    </div>
  );
}

export default function EventGroup(props: Props) {
  const isConversation = () => props.group.type === "conversation";
  const isSingleMessage = () => isConversation() && props.group.events.length === 1;
  // A lone call reads as the call it was, not as a conversation.
  const loneCall = () => (isSingleMessage() ? callSummary(props.group.events[0]) : null);

  const callPeer = () => {
    if (!loneCall()) return null;
    const [call] = props.group.events;
    const peer = `phone:${call.conversation_id}`;
    return extractIdentifiers([call]).includes(peer) ? peer : null;
  };

  const sharedCaller = createMemo(() => {
    if (props.recordings?.length !== 1) return false;
    const peer = callPeer();
    if (!peer) return false;
    const caller = getResolvedIdentity(peer);
    if (!caller?.contactId || !caller.name || caller.isSelf) return false;
    const [recording] = props.recordings;
    const linked = recordingContacts(recording.people);
    return linked.length ? linked.includes(caller.contactId) : extractIdentifiers([recording]).includes(peer);
  });

  // Check if group contains highlighted event
  const containsHighlighted = () =>
    props.highlightEventId !== undefined &&
    (props.group.events.some((e) => e.id === props.highlightEventId) ||
      props.recordings?.some((r) => r.id === props.highlightEventId));

  // Auto-expand if highlighted event is in group (sessions only — conversations
  // open the dedicated pane on click, so inline expansion is not used).
  const [expanded, setExpanded] = createSignal(
    !isConversation() && (props.defaultExpanded ?? containsHighlighted())
  );

  // Update expansion when highlighted changes
  createEffect(() => {
    if (!isConversation() && containsHighlighted() && !expanded()) {
      setExpanded(true);
    }
  });

  const handleHeaderClick = () => {
    if (isConversation()) {
      props.onOpenInWorkspace?.(props.group.events[0]);
      return;
    }
    const newState = !expanded();
    setExpanded(newState);
    props.onExpandedChange?.(props.group.id, newState);
  };

  const isSpotifySession = () =>
    (props.group.source === "spotify" || props.group.source === "spotify-friends") &&
    props.group.type === "session";

  const sessionAlbumArts = () =>
    isSpotifySession()
      ? getSessionAlbumArts(props.group.events, 4, props.trackImageMap)
      : [];

  // Journal groups render as a single summary card that opens the journal pane
  if (props.group.source === "journal" && props.group.type === "session") {
    return (
      <JournalCard
        events={props.group.events}
        isHighlighted={containsHighlighted()}
        onToggleJournal={props.onToggleJournal}
      />
    );
  }

  // Recall sessions render as a thumbnail strip with collapsed OCR
  if (props.group.source === "recall" && props.group.type === "session") {
    return (
      <RecallSessionCard
        group={props.group}
        attachmentsByEvent={props.attachmentsByEvent ?? {}}
        isHighlighted={containsHighlighted()}
        setEventRef={props.setEventRef}
        highlightEventId={props.highlightEventId}
      />
    );
  }

  // Swarm check-ins render as a flat visit card (both merged sessions and
  // singles) — expandable child rows would just repeat the venue name.
  if (props.group.source === "swarm") {
    return (
      <CheckinCard
        group={props.group}
        highlightEventId={props.highlightEventId}
        setEventRef={props.setEventRef}
        onPersonClick={props.onPersonClick}
      />
    );
  }

  // For single events, just render the card
  if (props.group.type === "single") {
    return <SingleEventCard {...props} event={props.group.events[0]} />;
  }

  const groupContent = () => {
    if (props.group.projectThreads) {
      return <AIProjectCard group={props.group} highlightEventId={props.highlightEventId} onOpen={props.onOpenInWorkspace} />;
    }
    if (isConversation() && !loneCall() && SOCIAL_SOURCES.includes(props.group.source)) {
      return <SocialConversationCard group={props.group} onOpen={handleHeaderClick} />;
    }
    const participantNames = createMemo(() => (props.group.participants ?? []).map(getDisplayName));
    const participantsRepeatLabel = () => isConversation() && participantNames().join(", ") === props.group.label;
    const title = () => getResolvedNameOr(callPeer(), props.group.label);
    const time = () => loneCall()
      ? formatTimeRange(props.group.timeRange.start, props.group.events[0].end_timestamp)
      : formatTime(props.group.timeRange.start);

    return (
      <>
        <button
          class="w-full items-start gap-2 hover:bg-accent/30 transition-colors rounded-t-lg text-left"
          classList={{ "grid grid-cols-subgrid col-span-full px-3 pt-3": sharedCaller(), "flex p-3": !sharedCaller() }}
          aria-label={sharedCaller() ? `${time()} ${sourceLabel(props.group.source)} ${loneCall()} ${title()}` : undefined}
          onClick={handleHeaderClick}
        >
          {/* Time */}
          <span class={`text-xs text-muted-foreground shrink-0 font-mono pt-0.5 ${loneCall() ? "min-w-12" : "w-12"}`}>
            {time()}
          </span>

          {/* Album art grid for spotify sessions */}
          <AlbumArtGrid urls={sessionAlbumArts()} />

          {/* Content */}
          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-2 mb-1" classList={{ "flex-wrap gap-y-0.5": !!loneCall() }}>
              <span class="text-xs font-medium source-label" style={getSourceColorStyle(props.group.source)}>
                {sourceLabel(props.group.source)}
              </span>
              <span class="text-xs text-muted-foreground">
                {loneCall() ?? (props.group.type === "conversation" ? props.group.type : props.group.summary)}
                {/* For friends sources, add clickable participant name */}
                <Show when={props.group.source === "spotify-friends" && props.group.participants?.[0]}>
                  {" "}&bull;{" "}
                  <button
                    class="cursor-pointer hover:text-primary hover:underline"
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onPersonClick?.(props.group.participants?.[0] ?? "", props.group.source, e);
                    }}
                  >
                    {getDisplayName(props.group.participants?.[0] ?? "")}
                  </button>
                </Show>
              </span>
            </div>

            <Show when={!sharedCaller()}>
              <p class="flex items-center gap-1.5 text-sm font-medium">
                <Show when={props.group.source === "t3code" && props.group.events[0].ai_project}>
                  {project => <DayProjectIcon icon={props.group.events[0].t3_project_icon} project={project()} />}
                </Show>
                <span class="truncate">{title()}</span>
              </p>
            </Show>

            <Show when={!isSingleMessage()}>
              <div class="flex items-center gap-2 mt-1 text-xs text-muted-foreground">
                {(() => {
                  const items: string[] = [];
                  if (props.group.type === "conversation") items.push(props.group.summary);
                  const qualifier = totalQualifier(props.group.events);
                  if (props.group.totalDuration && qualifier !== null) {
                    items.push(qualifier + formatDuration(props.group.totalDuration));
                  }
                  if (props.group.timeRange.start !== props.group.timeRange.end) {
                    items.push(formatTimeRange(props.group.timeRange.start, props.group.timeRange.end));
                  }
                  return items.join(" \u00b7 ");
                })()}
              </div>
            </Show>

            {/* Hide participants for friends sources since it's in the header */}
            <Show when={!callPeer() && participantNames().length > 0 && !participantsRepeatLabel() && props.group.source !== "spotify-friends"}>
              <p class="text-xs text-muted-foreground mt-1">
                {participantNames().slice(0, 3).join(", ")}
                <Show when={participantNames().length > 3}>
                  <span> +{participantNames().length - 3}</span>
                </Show>
              </p>
            </Show>
          </div>

          {/* Trailing affordance: dropdown arrow for sessions, open-pane hint for conversations */}
          <div class="shrink-0 text-muted-foreground">
            <Show
              when={isConversation()}
              fallback={
                <IconChevronDown class={`w-4 h-4 transition-transform ${expanded() ? "rotate-180" : ""}`} />
              }
            >
              <IconGridView class="w-4 h-4" aria-label="Opens conversation pane" />
            </Show>
          </div>
        </button>

        <For each={props.recordings}>
          {(recording) => (
            <>
              <div class={sharedCaller() ? "col-start-2 col-end-4 pr-3" : "px-3"}>
                <RecordingCaller context="timeline" event={recording} />
              </div>
              <div class="col-span-full px-3 pb-3">
                <CallAudio call={props.group.events[0]} recording={recording} />
              </div>
            </>
          )}
        </For>

        {/* Expanded content */}
        <Show when={expanded()}>
          <div class="border-t border-border">
            <Show when={isJellyfin(props.group)}>
              <JellyfinPlays
                events={props.group.events}
                highlightEventId={props.highlightEventId}
                setEventRef={props.setEventRef}
              />
            </Show>
            {/* Jellyfin draws its own rows above. */}
            <For each={isJellyfin(props.group) ? [] : props.group.events}>
              {(event) => {
                const trackArt = () =>
                  isSpotifyEvent(event)
                    ? getEventAlbumArt(event, props.trackImageMap)
                    : null;
                return (
                  <div
                    id={`event-${event.id}`}
                    ref={(el) => props.setEventRef?.(event.id, el)}
                    class="border-b border-border/50 last:border-b-0"
                  >
                    <div class="pl-14 pr-3 py-2">
                      <div class="flex items-start gap-2">
                        <span class="text-xs text-muted-foreground shrink-0 w-12 font-mono">
                          {formatTime(event.timestamp)}
                        </span>
                        <Show when={trackArt()}>
                          {(url) => (
                            <img
                              src={url()}
                              alt=""
                              class="w-7 h-7 rounded-xs shrink-0 object-cover"
                              loading="lazy"
                            />
                          )}
                        </Show>
                        <div class="flex-1 min-w-0">
                          {/* Don't show sender for friends sources - friend name is in header */}
                          <Show when={props.group.source !== "spotify-friends"}>
                            <Show when={getSenderLabel(event)}>
                              {(senderName) => (
                                <span class="text-xs text-muted-foreground">&lt;{senderName()}&gt; </span>
                              )}
                            </Show>
                          </Show>
                          <span
                            class={`text-sm ${event.id === props.highlightEventId ? "bg-yellow-500/20 px-1 rounded" : ""}`}
                          >
                            {(() => {
                              // Trakt sessions: title (movie/show name) is preferred over content (IMDB id).
                              if (props.group.source === "trakt") return event.title || event.content;
                              // YouTube: content is the channel name (already in the <sender> prefix); title is the video.
                              if (props.group.source === "youtube") return event.title || event.content;
                              const content = getConversationContent(event);
                              if (content) {
                                if (event.source === "discord") {
                                  return discordMentionsToPlainText(content, event.raw_data, { user: discordUserResolver }, { timeZone: viewerTimeZone() });
                                }
                                return content;
                              }
                              // Sessions and singles from non-message sources (chrome, youtube, etc.):
                              // title is genuinely meaningful when content is empty.
                              return event.title;
                            })()}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </>
    );
  };

  return (
    <div
      class="relative pl-8 pb-4"
      id={loneCall() ? `event-${props.group.events[0].id}` : undefined}
      ref={(el) => {
        if (props.group.projectThreads) {
          for (const event of props.group.events) props.setEventRef?.(event.id, el);
        }
        if (!loneCall()) return;
        props.setEventRef?.(props.group.events[0].id, el);
        for (const recording of props.recordings ?? []) props.setEventRef?.(recording.id, el);
      }}
    >
      {/* Timeline spine */}
      <div class="absolute left-3 top-0 bottom-0 w-px bg-border timeline-spine" />

      {/* Group node */}
      <div
        class="absolute left-1 top-1 w-5 h-5 rounded-full flex items-center justify-center source-icon"
        style={getSourceColorStyle(props.group.source)}
      >
        <SourceIcon source={props.group.source} class="w-3 h-3" />
      </div>

      {/* Group card — elevated surface marks it as openable */}
      <div
        class="rounded-lg bg-card transition-colors"
        classList={{
          "ring-2 ring-ring": containsHighlighted(),
          "grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2": sharedCaller(),
        }}
      >
        {groupContent()}
      </div>
    </div>
  );
}
