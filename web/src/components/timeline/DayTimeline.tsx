import { type EventGroupData, isConversationEventType } from "@shared/grouping";
import { groupAIProjects } from "./aiProjectGroups";
import { activityView, includeAIEvent, showsProjects } from "./aiActivity";
import { callRecordingsMeta } from "@platforms/call-recordings/meta";
import { isCallEventType } from "@platforms/call-recordings/shared/calls";
import { asRecord, parseRawData } from "@platforms/discord/shared/forward";
import type { GuildTimelineMode } from "@platforms/discord/shared/sync-mode";
import { useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show, Suspense } from "solid-js";
import { fetchTrackImages } from "../../lib/api";
import { withoutDuplicateHealthEvents } from "../../platforms/google/health-events";
import { hiddenSources } from "../../lib/hiddenSourcesStore";
import { navigateToIdentity } from "../../lib/identities";
import { useDayEvents } from "../../lib/queries";
import { getAlbumArtUrl, getTrackUri } from "../../platforms/spotify/art";
import { staleContentClass } from "../../lib/stale-content";
import type { TimelineEvent } from "../../lib/types";
import { IconAdd, IconAutoAwesome, IconChevronLeft, IconChevronRight, IconEditNote, IconMap, IconMenuBook, IconTrain } from "../../ui/icons";
import { type DayMap, DayMapContext } from "../map/RouteOutline";
import EventGroup from "./EventGroup";
import GmailPreview from "../../platforms/google/gmail/GmailPreview";
import FirstImport from "./FirstImport";
import { isBriefPlay } from "@platforms/jellyfin/shared/plays";
import DayHealthPanel from "./DayHealthPanel";
import SourceFilterButton from "./SourceFilterButton";
import TimeSection from "./TimeSection";

interface Props {
  date: string;  // YYYY-MM-DD
  highlightEventId?: number;
  onOpenConversation?: (event: TimelineEvent) => void;
  onOpenInWorkspace?: (event: TimelineEvent) => void;
  onPreviousDay?: () => void;
  onNextDay?: () => void;
  onOpenDatePicker: () => void;
  // Map pane controls
  dayMap?: DayMap;
  showMapToggle?: boolean;
  isMapOpen?: boolean;
  onToggleMap?: () => void;
  // Summary pane controls
  showSummaryToggle?: boolean;
  isSummaryOpen?: boolean;
  onToggleSummary?: () => void;
  // Journal pane controls
  showJournalToggle?: boolean;
  isJournalOpen?: boolean;
  onToggleJournal?: () => void;
  // Manual event entry
  onAddEvent?: (date: string) => void;
  onAddTransport?: (date: string) => void;
  onEditEvent?: (event: TimelineEvent) => void;
  onDeleteEvent?: (event: TimelineEvent) => void;
}

// Normalize timestamp to string
function toTimestampString(ts: string | Date | null): string | null {
  if (!ts) return null;
  if (typeof ts === "string") return ts;
  if (ts instanceof Date) return ts.toISOString();
  return null;
}

// Get hour from timestamp
function getHour(ts: string | Date | null): number {
  if (!ts) return 0;
  const str = toTimestampString(ts);
  if (!str) return 0;
  return parseInt(str.slice(11, 13));
}

function hideDiscordConversation(
  group: EventGroupData<TimelineEvent>,
  modes: Record<string, GuildTimelineMode>,
  highlightEventId: number | undefined,
): boolean {
  if (group.source !== "discord" || group.type !== "conversation") return false;
  const first = group.events[0];
  if (!first.type.startsWith("message:guild") || isCallEventType(first.type)) return false;
  if (highlightEventId !== undefined && group.events.some(e => e.id === highlightEventId)) return false;
  const raw = asRecord(parseRawData(first.raw_data));
  const guild = asRecord(raw?._channel)?.guild_id;
  if (typeof guild !== "string") return false;
  const mode = modes[guild];
  if (mode !== "participating") return mode === "never";
  // Participants are the authors in this window. Legacy archives can have
  // a username instead of an account ID, so we can't identify their owner.
  const owner = first.source_account;
  return !!owner && /^\d+$/.test(owner) && !group.participants?.includes(`discord:${owner}`);
}

// Group events by time-of-day period
function groupByPeriod(groups: EventGroupData<TimelineEvent>[]): {
  morning: EventGroupData<TimelineEvent>[];
  afternoon: EventGroupData<TimelineEvent>[];
  evening: EventGroupData<TimelineEvent>[];
  night: EventGroupData<TimelineEvent>[];
} {
  const periods = {
    morning: [] as EventGroupData<TimelineEvent>[],
    afternoon: [] as EventGroupData<TimelineEvent>[],
    evening: [] as EventGroupData<TimelineEvent>[],
    night: [] as EventGroupData<TimelineEvent>[],
  };

  for (const group of groups) {
    const hour = getHour(group.timeRange.start);
    if (hour >= 6 && hour < 12) {
      periods.morning.push(group);
    } else if (hour >= 12 && hour < 18) {
      periods.afternoon.push(group);
    } else if (hour >= 18 && hour < 24) {
      periods.evening.push(group);
    } else {
      periods.night.push(group);
    }
  }

  return periods;
}

// Format date for header
function formatDateHeader(dateStr: string): string {
  const date = new Date(dateStr + "T12:00:00Z");
  return date.toLocaleDateString([], {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// Storage key for expanded groups
const EXPANDED_GROUPS_KEY = "timeline:expandedGroups";

// Load expanded groups from localStorage
function loadExpandedGroups(): Set<string> {
  try {
    const stored = localStorage.getItem(EXPANDED_GROUPS_KEY);
    if (stored) {
      return new Set(JSON.parse(stored));
    }
  } catch {
    // Ignore errors
  }
  return new Set();
}

// Save expanded groups to localStorage
function saveExpandedGroups(groups: Set<string>) {
  try {
    localStorage.setItem(EXPANDED_GROUPS_KEY, JSON.stringify(Array.from(groups)));
  } catch {
    // Ignore errors
  }
}

export default function DayTimeline(props: Props) {
  const navigate = useNavigate();
  const dayEventsQuery = useDayEvents(() => ({ date: props.date }));
  const data = () => dayEventsQuery.data ?? null;
  const error = () => dayEventsQuery.error ? String(dayEventsQuery.error) : null;
  const [gmailCount, setGmailCount] = createSignal(0);
  const [importing, setImporting] = createSignal(false);
  createEffect(on(() => props.date, () => setImporting(false)));
  const dayEventsAreStale = () => dayEventsQuery.isPlaceholderData;
  const gmailDay = () => !importing() && !dayEventsAreStale() && data()?.gmailAvailable && props.date;
  const sources = () => {
    const counts = data()?.summary.bySource;
    return gmailCount() ? [...counts ?? [], { source: "gmail", count: gmailCount() }] : counts;
  };
  const showingGmail = () => gmailCount() > 0 && !hiddenSources().has("gmail");
  const showFirstImport = () => importing() || (!dayEventsAreStale() && data()?.archiveEmpty && !showingGmail());
  const dayMap = props.dayMap && {
    ...props.dayMap,
    current: (id: number) => {
      const day = data();
      return !dayEventsAreStale() && day?.date === props.date && day.events.some(event => event.id === id);
    },
  };
  const [expandedGroups, setExpandedGroups] = createSignal<Set<string>>(loadExpandedGroups());
  const [showHiddenDiscord, setShowHiddenDiscord] = createSignal(false);
  createEffect(on(() => props.date, () => setShowHiddenDiscord(false)));
  // Fetch cached album art for Spotify events that don't have images in raw_data
  const [trackImageMap] = createResource(
    () => {
      // The source memo is owned above the local timeline Suspense boundary.
      // Only read the Query resource once its initial request has settled so a
      // pending day fetch cannot charge the route-level boundary instead.
      if (dayEventsQuery.isPending || dayEventsQuery.isLoadingError) {
        return undefined;
      }
      const dayData = data();
      if (!dayData) return undefined;
      const uris = new Set<string>();
      for (const event of dayData.events) {
        if (event.source !== "spotify" && event.source !== "spotify-friends") continue;
        if (getAlbumArtUrl(event.raw_data)) continue;
        const uri = getTrackUri(event.raw_data);
        if (uri) uris.add(uri);
      }
      return uris.size > 0 ? [...uris] : undefined;
    },
    async (uris) => {
      // Only decoration, and reading a failed resource would take the whole day down with it.
      const images = await fetchTrackImages(uris).catch(() => ({}));
      return new Map<string, string>(Object.entries(images));
    }
  );

  let scrollContainerRef: HTMLDivElement | undefined;

  // When the day changes width (narrowed for a pane with no room beside it, or shown again after a
  // phone hid it), its content reflows. The browser's scroll anchoring keeps the top of the view in
  // place; what matters is the row just activated, which is what the eye is on as a pane opens. Keep
  // that row where it was until the day is scrolled some other way.
  let anchor: { node: Element; top: number } | undefined;
  onMount(() => {
    const el = scrollContainerRef;
    if (!el) throw new Error("DayTimeline: scroll container not mounted");
    // Measured on screen rather than within the list, so a header that wraps at the new width is
    // made up for too.
    const offset = (node: Element) => node.getBoundingClientRect().top;
    let width = el.clientWidth;
    // A click, whether from a pointer or from Enter or Space, before the row's own handler opens a pane.
    const activate = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !el.clientWidth) return;
      const node = event.target.closest("button, a") ?? event.target;
      anchor = { node, top: offset(node) };
    };
    const release = () => (anchor = undefined);
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      // A hidden day keeps its anchor for when it is shown again.
      if (!width || !anchor?.node.isConnected) return;
      el.scrollTop += offset(anchor.node) - anchor.top;
    });
    observer.observe(el);
    el.addEventListener("click", activate, { capture: true });
    for (const type of ["wheel", "touchmove", "keydown"]) el.addEventListener(type, release, { passive: true });
    onCleanup(() => {
      observer.disconnect();
      el.removeEventListener("click", activate, { capture: true });
      for (const type of ["wheel", "touchmove", "keydown"]) el.removeEventListener(type, release);
    });
  });

  const eventRefs = new Map<number, HTMLDivElement>();

  // Set ref for an event
  const setEventRef = (eventId: number, el: HTMLDivElement) => {
    eventRefs.set(eventId, el);
  };

  // Scroll to highlighted event after the day's data has rendered.
  createEffect(on(
    () => [data(), props.highlightEventId] as const,
    ([dayData, eventId]) => {
      if (!dayData || !eventId) return;
      // Wait for refs to be set after render; a newer highlight or leaving the day cancels it.
      const timer = setTimeout(() => {
        anchor = undefined;
        eventRefs.get(eventId)?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 100);
      onCleanup(() => clearTimeout(timer));
    }
  ));

  // Handle group expansion changes
  const handleExpandedChange = (groupId: string, expanded: boolean) => {
    const current = new Set(expandedGroups());
    if (expanded) {
      current.add(groupId);
    } else {
      current.delete(groupId);
    }
    setExpandedGroups(current);
    saveExpandedGroups(current);
  };

  // Handle person click
  const handlePersonClick = async (identifier: string, source: string, e: MouseEvent) => {
    e.stopPropagation();
    await navigateToIdentity(navigate, identifier, source);
  };

  // Share the groups with the header without suspending the route on initial load.
  const groupedDay = createMemo(() => {
    if (dayEventsQuery.isPending || dayEventsQuery.isLoadingError) return null;
    const d = data();
    if (!d) return null;
    const hidden = hiddenSources();
    const visible = withoutDuplicateHealthEvents(d.events).filter(e =>
      !hidden.has(e.source) && includeAIEvent(e) && (!isBriefPlay(e) || e.id === props.highlightEventId),
    );
    // Filter sources after matching. Hiding a candidate cannot resolve an ambiguous link.
    const recordings = hidden.has(callRecordingsMeta.id) ? undefined : d.callRecordings;
    const attached = new Set(visible.flatMap(e => recordings?.[e.id]?.map(r => r.id) ?? []));
    const events = visible.filter(e => !attached.has(e.id));
    const standaloneLinks = (id: number) => d.callLinks?.[id]?.filter(call => !hidden.has(call.source));
    const groups = groupAIProjects(events, showsProjects);
    const modes = d.discordTimeline;
    const filtered = modes ? groups.filter(group => !hideDiscordConversation(group, modes, props.highlightEventId)) : groups;
    const target = props.highlightEventId && d.events.find(e => e.id === props.highlightEventId);
    const filteredLink = target && !hidden.has(target.source) && activityView(target.source) !== "all" &&
      !groups.some(group => group.events.includes(target)) ? target : undefined;
    return { groups, filtered, hiddenCount: groups.length - filtered.length, recordings, standaloneLinks, filteredLink };
  });

  const hiddenChats = () => {
    const count = groupedDay()?.hiddenCount;
    return count ? `${count} hidden Discord chat${count === 1 ? "" : "s"}` : undefined;
  };

  return (
    <div class="@container h-full flex flex-col">
      {/* Day header: one row when the day is wide enough for it, whatever the window */}
      <div class="shrink-0 border-b border-border bg-card px-2 py-2 sm:px-4 sm:py-3 @3xl:flex @3xl:items-center @3xl:justify-between @3xl:gap-4">
        <div class="flex min-w-0 items-center gap-1 sm:gap-2">
          <button
            type="button"
            class="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={props.onPreviousDay}
            aria-label="Previous day"
            title="Previous day"
          >
            <IconChevronLeft class="h-5 w-5" aria-hidden />
          </button>
          <button
            type="button"
            class="min-h-12 min-w-0 flex-1 rounded-xl px-2 py-1 text-center transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring @3xl:text-left"
            onClick={props.onOpenDatePicker}
            aria-label={`Choose date, currently ${formatDateHeader(props.date)}`}
          >
            <h1 class="truncate font-display text-lg font-semibold sm:text-2xl">{formatDateHeader(props.date)}</h1>
            <p class={`text-xs text-muted-foreground ${staleContentClass(dayEventsAreStale())}`} aria-busy={dayEventsAreStale()}>
              <Suspense fallback={null}>
                <Show when={data()}>
                  {(d) => <>{d().summary.totalEvents.toLocaleString()} events</>}
                </Show>
              </Suspense>
            </p>
          </button>
          <button
            type="button"
            class="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl transition-colors enabled:hover:bg-accent disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            disabled={!props.onNextDay}
            onClick={() => props.onNextDay?.()}
            aria-label="Next day"
            title="Next day"
          >
            <IconChevronRight class="h-5 w-5" aria-hidden />
          </button>
        </div>

        {/* Header actions */}
        <div class="mt-2 flex items-center justify-center border-t border-border pt-2 @3xl:mt-0 @3xl:shrink-0 @3xl:border-t-0 @3xl:pt-0">
          {/* Add event button with dropdown */}
          <Show when={props.onAddEvent}>
            {(_) => {
              const [showMenu, setShowMenu] = createSignal(false);
              let menuRef: HTMLDivElement | undefined;

              // Close on outside click
              const handleClickOutside = (e: MouseEvent) => {
                if (menuRef && !menuRef.contains(e.target as Node)) {
                  setShowMenu(false);
                }
              };

              createEffect(() => {
                if (!showMenu()) return;
                document.addEventListener("click", handleClickOutside, true);
                onCleanup(() => document.removeEventListener("click", handleClickOutside, true));
              });

              return (
                <div class="relative" ref={menuRef}>
                  <button
                    type="button"
                    class="flex h-12 w-12 items-center justify-center rounded-xl transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    onClick={() => setShowMenu(!showMenu())}
                    aria-label="Add event"
                    aria-expanded={showMenu()}
                    aria-haspopup="menu"
                    title="Add event"
                  >
                    <IconAdd class="h-5 w-5" aria-hidden />
                  </button>
                  <Show when={showMenu()}>
                    <div
                      class="absolute left-0 top-full z-20 mt-1 min-w-[160px] rounded-xl border border-border bg-popover py-1 text-popover-foreground shadow-lg sm:left-auto sm:right-0"
                      role="menu"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        class="flex min-h-12 w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-accent"
                        onClick={() => { setShowMenu(false); props.onAddEvent?.(props.date); }}
                      >
                        <IconEditNote class="h-5 w-5 text-muted-foreground" aria-hidden />
                        Note
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        class="flex min-h-12 w-full items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-accent"
                        onClick={() => { setShowMenu(false); props.onAddTransport?.(props.date); }}
                      >
                        <IconTrain class="h-5 w-5 text-muted-foreground" aria-hidden />
                        Transport
                      </button>
                    </div>
                  </Show>
                </div>
              );
            }}
          </Show>

          {/* Journal toggle button */}
          <Show when={props.showJournalToggle}>
            <button
              type="button"
              class={`flex h-12 w-12 items-center justify-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                props.isJournalOpen
                  ? "bg-secondary text-secondary-foreground"
                  : "hover:bg-accent"
              }`}
              onClick={props.onToggleJournal}
              aria-label={props.isJournalOpen ? "Hide journal" : "Show journal"}
              aria-pressed={Boolean(props.isJournalOpen)}
              title={props.isJournalOpen ? "Hide journal (j)" : "Show journal (j)"}
            >
              <IconMenuBook class="h-5 w-5" aria-hidden />
            </button>
          </Show>

          {/* Summary toggle button */}
          <Show when={props.showSummaryToggle}>
            <button
              type="button"
              class={`flex h-12 w-12 items-center justify-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                props.isSummaryOpen
                  ? "bg-secondary text-secondary-foreground"
                  : "hover:bg-accent"
              }`}
              onClick={props.onToggleSummary}
              aria-label={props.isSummaryOpen ? "Hide AI summary" : "Show AI summary"}
              aria-pressed={Boolean(props.isSummaryOpen)}
              title={props.isSummaryOpen ? "Hide AI summary (s)" : "Show AI summary (s)"}
            >
              <IconAutoAwesome class="h-5 w-5" aria-hidden />
            </button>
          </Show>

          {/* Map toggle button */}
          <Show when={props.showMapToggle}>
            <button
              type="button"
              class={`flex h-12 w-12 items-center justify-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                props.isMapOpen
                  ? "bg-secondary text-secondary-foreground"
                  : "hover:bg-accent"
              }`}
              onClick={props.onToggleMap}
              aria-label={props.isMapOpen ? "Hide map" : "Show map"}
              aria-pressed={Boolean(props.isMapOpen)}
              title={props.isMapOpen ? "Hide map (m)" : "Show map (m)"}
            >
              <IconMap class="h-5 w-5" aria-hidden />
            </button>
          </Show>

          {/* Source filter button */}
          <div class={staleContentClass(dayEventsAreStale())} aria-busy={dayEventsAreStale()}>
            <Suspense fallback={<SourceFilterButton bySource={undefined} />}>
              <SourceFilterButton
                bySource={sources()}
                dayFilter={hiddenChats() ? {
                  label: `Include ${hiddenChats()}`,
                  checked: showHiddenDiscord(),
                  disabled: dayEventsAreStale(),
                  onToggle: () => setShowHiddenDiscord(value => !value),
                } : undefined}
              />
            </Suspense>
          </div>
        </div>
      </div>

      {/* Timeline content. A local <Suspense> keeps the header/toggles above
          mounted while the day-events fetch is pending — only this area shows a
          fallback. periods()/data() are read here (under this boundary), so
          their suspension is caught locally rather than bubbling to the route. */}
      <div ref={scrollContainerRef} class="flex-1 overflow-auto p-4">
        <Suspense fallback={
          <div class="flex items-center justify-center py-8 text-sm text-muted-foreground">
            Loading events...
          </div>
        }>
        <Show when={error()}>
          <div class="text-center py-8 text-red-500">Error: {error()}</div>
        </Show>

        <Show when={gmailDay()} keyed>
          {date => <GmailPreview date={date} refresh={dayEventsQuery.dataUpdatedAt} hidden={hiddenSources().has("gmail")} onCount={setGmailCount} />}
        </Show>
        <Show when={showFirstImport()}>
          <FirstImport onActive={setImporting} />
        </Show>
        <Show when={!importing() && data() && !data()?.archiveEmpty && groupedDay()}>
          {(day) => {
            // Reuse the original group objects so revealing conversations doesn't
            // remount the other cards (including playing recordings).
            const p = createMemo(() => ({
              ...day(),
              ...groupByPeriod(showHiddenDiscord() ? day().groups : day().filtered),
            }));
            return <DayMapContext.Provider value={dayMap}>
            <Suspense fallback={null}>
              <DayHealthPanel date={props.date} />
            </Suspense>

            <div class={staleContentClass(dayEventsAreStale())} aria-busy={dayEventsAreStale()}>
              <Show when={p().filteredLink} keyed>
                {event => (
                  <div ref={el => setEventRef(event.id, el)} class="py-3 text-center text-sm text-muted-foreground">
                    AI activity filters hide this event.{" "}
                    <Show when={event.conversation_id && event.title && isConversationEventType(event.type)}>
                      <button type="button" class="text-primary hover:underline" onClick={() => props.onOpenInWorkspace?.(event)}>
                        Open linked thread
                      </button>
                    </Show>
                  </div>
                )}
              </Show>
              {/* Night Section (12am-6am) */}
              <Show when={p().night.length > 0}>
                <TimeSection label="Night">
                  <For each={p().night}>
                    {(group) => (
                      <EventGroup
                        group={group}
                        highlightEventId={props.highlightEventId}
                        defaultExpanded={expandedGroups().has(group.id)}
                        trackImageMap={trackImageMap()}
                        attachmentsByEvent={data()?.attachments}
                        recordings={p().recordings?.[group.events[0].id]}
                        linkedCalls={p().standaloneLinks(group.events[0].id)}
                        onOpenConversation={props.onOpenConversation}
                        onOpenInWorkspace={props.onOpenInWorkspace}
                        onPersonClick={handlePersonClick}
                        onExpandedChange={handleExpandedChange}
                        setEventRef={setEventRef}
                        onEditEvent={props.onEditEvent}
                        onDeleteEvent={props.onDeleteEvent}
                        onToggleJournal={props.onToggleJournal}
                      />
                    )}
                  </For>
                </TimeSection>
              </Show>

              {/* Morning Section (6am-12pm) */}
              <Show when={p().morning.length > 0}>
                <TimeSection label="Morning">
                  <For each={p().morning}>
                    {(group) => (
                      <EventGroup
                        group={group}
                        highlightEventId={props.highlightEventId}
                        defaultExpanded={expandedGroups().has(group.id)}
                        trackImageMap={trackImageMap()}
                        attachmentsByEvent={data()?.attachments}
                        recordings={p().recordings?.[group.events[0].id]}
                        linkedCalls={p().standaloneLinks(group.events[0].id)}
                        onOpenConversation={props.onOpenConversation}
                        onOpenInWorkspace={props.onOpenInWorkspace}
                        onPersonClick={handlePersonClick}
                        onExpandedChange={handleExpandedChange}
                        setEventRef={setEventRef}
                        onEditEvent={props.onEditEvent}
                        onDeleteEvent={props.onDeleteEvent}
                        onToggleJournal={props.onToggleJournal}
                      />
                    )}
                  </For>
                </TimeSection>
              </Show>

              {/* Afternoon Section (12pm-6pm) */}
              <Show when={p().afternoon.length > 0}>
                <TimeSection label="Afternoon">
                  <For each={p().afternoon}>
                    {(group) => (
                      <EventGroup
                        group={group}
                        highlightEventId={props.highlightEventId}
                        defaultExpanded={expandedGroups().has(group.id)}
                        trackImageMap={trackImageMap()}
                        attachmentsByEvent={data()?.attachments}
                        recordings={p().recordings?.[group.events[0].id]}
                        linkedCalls={p().standaloneLinks(group.events[0].id)}
                        onOpenConversation={props.onOpenConversation}
                        onOpenInWorkspace={props.onOpenInWorkspace}
                        onPersonClick={handlePersonClick}
                        onExpandedChange={handleExpandedChange}
                        setEventRef={setEventRef}
                        onEditEvent={props.onEditEvent}
                        onDeleteEvent={props.onDeleteEvent}
                        onToggleJournal={props.onToggleJournal}
                      />
                    )}
                  </For>
                </TimeSection>
              </Show>

              {/* Evening Section (6pm-12am) */}
              <Show when={p().evening.length > 0}>
                <TimeSection label="Evening">
                  <For each={p().evening}>
                    {(group) => (
                      <EventGroup
                        group={group}
                        highlightEventId={props.highlightEventId}
                        defaultExpanded={expandedGroups().has(group.id)}
                        trackImageMap={trackImageMap()}
                        attachmentsByEvent={data()?.attachments}
                        recordings={p().recordings?.[group.events[0].id]}
                        linkedCalls={p().standaloneLinks(group.events[0].id)}
                        onOpenConversation={props.onOpenConversation}
                        onOpenInWorkspace={props.onOpenInWorkspace}
                        onPersonClick={handlePersonClick}
                        onExpandedChange={handleExpandedChange}
                        setEventRef={setEventRef}
                        onEditEvent={props.onEditEvent}
                        onDeleteEvent={props.onDeleteEvent}
                        onToggleJournal={props.onToggleJournal}
                      />
                    )}
                  </For>
                </TimeSection>
              </Show>

              {/* Empty state */}
              <Show when={
                !showingGmail() && !p().filteredLink &&
                p().morning.length === 0 &&
                p().afternoon.length === 0 &&
                p().evening.length === 0 &&
                p().night.length === 0
              }>
                <div class="text-center py-8 text-muted-foreground">
                  <Show when={hiddenChats()} fallback="No events for this day">
                    {(label) => (
                      <button
                        type="button"
                        class="min-h-12 text-sm text-primary hover:underline"
                        disabled={dayEventsAreStale()}
                        onClick={() => setShowHiddenDiscord(true)}
                      >
                        Show {label()}
                      </button>
                    )}
                  </Show>
                </div>
              </Show>
            </div>
            </DayMapContext.Provider>;
          }}
        </Show>
        </Suspense>
      </div>
    </div>
  );
}
