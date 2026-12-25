import { createSignal, createEffect, createMemo, on, onCleanup, For, Show } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { useScrollToAnchor } from "../lib/useScrollToAnchor";
import { buildConversationUrl } from "../lib/routes";
import type { TimelineEvent, TimelineConversationPane } from "../lib/types";
import DateSidebar from "./timeline/DateSidebar";
import DayTimeline from "./timeline/DayTimeline";
import ConversationPane from "./timeline/ConversationPane";
import type { DayMap, Journey } from "./map/RouteOutline";
import { createPhoneWidth } from "../lib/viewport";
import MapPane from "./timeline/MapPane";
import SummaryPane from "./timeline/SummaryPane";
import JournalPane from "./timeline/JournalPane";
import GoToDateDialog from "./timeline/GoToDateDialog";
import KeyboardShortcutsDialog from "./timeline/KeyboardShortcutsDialog";
import ManualEventModal from "./ManualEventModal";
import TransportEventModal from "./TransportEventModal";
import { fetchEvent } from "../lib/api";
import { getToday, resolveTimelineDate } from "../lib/timelineDate";
import { useDeleteManualEvent } from "../lib/queries";

// Generate unique pane ID
function generatePaneId(): string {
  return `pane-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export default function TimelineView() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const deleteManualEventMutation = useDeleteManualEvent();

  const selectedDate = createMemo(() => resolveTimelineDate(searchParams.date));

  // A tab can stay open past UTC midnight. Unlock the next day without
  // moving the reader away from the day they have open.
  // Reschedule even if the clock moved back and the timer fires before midnight.
  const [today, setToday] = createSignal(getToday(), { equals: false });
  const refreshToday = () => setToday(getToday());
  createEffect(() => {
    const midnight = new Date(today());
    midnight.setUTCHours(24, 0, 0, 0);
    const timer = setTimeout(refreshToday, midnight.getTime() - Date.now());
    onCleanup(() => clearTimeout(timer));
  });
  const canGoNext = () => selectedDate() < today();

  // Map visibility from URL
  const showMapPane = () => searchParams.map === "true";

  // Router transitions can keep the old cards alive while the next day
  // renders. Their registration and disposal belong to that date alone.
  const day = createMemo(on(selectedDate, () => {
    const [journeys, setJourneys] = createSignal<Journey[]>([]);
    const [focus, setFocus] = createSignal<{ id: number }>();
    return { journeys, setJourneys, focus, setFocus };
  }));
  const dayMap: DayMap = {
    register(journey) {
      const { setJourneys } = day();
      setJourneys(current => [...current.filter(item => item.id !== journey.id), journey]);
      return () => setJourneys(current => current.filter(item => item !== journey));
    },
    open(id) {
      day().setFocus({ id });
      if (!showMapPane()) setSearchParams({ map: "true" }, { replace: true });
    },
  };

  createEffect(on(showMapPane, open => { if (!open) day().setFocus(undefined); }));

  // Summary pane visibility from URL
  const showSummaryPane = () => searchParams.summary === "true";

  // Journal pane visibility from URL
  const showJournalPane = () => searchParams.journal === "true";

  // Conversation panes (ephemeral workspace, not in URL)
  const [conversationPanes, setConversationPanes] = createSignal<TimelineConversationPane[]>([]);

  // Event highlight from URL hash + local state for map clicks
  const [localHighlightId, setLocalHighlightId] = createSignal<number | undefined>(undefined);
  const hashHighlightId = useScrollToAnchor();
  const highlightEventId = () => localHighlightId() ?? hashHighlightId();

  // Dialog state
  const [showGoToDateDialog, setShowGoToDateDialog] = createSignal(false);
  const [showHelpDialog, setShowHelpDialog] = createSignal(false);
  // Manual event modal state
  const [showEventModal, setShowEventModal] = createSignal(false);
  const [eventModalDate, setEventModalDate] = createSignal<string | undefined>(undefined);
  const [editingEvent, setEditingEvent] = createSignal<TimelineEvent | undefined>(undefined);
  // Transport event modal state
  const [showTransportModal, setShowTransportModal] = createSignal(false);
  const [transportModalDate, setTransportModalDate] = createSignal<string | undefined>(undefined);
  const [editingTransport, setEditingTransport] = createSignal<TimelineEvent | undefined>(undefined);

  // Navigation helpers
  const openConversation = (event: TimelineEvent) => {
    if (!event.conversation_id) return;
    navigate(buildConversationUrl(event.source, event.conversation_id, event.id));
  };

  // Handle add event from DayTimeline
  const handleAddEvent = (date: string) => {
    setEventModalDate(date);
    setEditingEvent(undefined);
    setShowEventModal(true);
  };

  // Handle add transport from DayTimeline
  const handleAddTransport = (date: string) => {
    setTransportModalDate(date);
    setEditingTransport(undefined);
    setShowTransportModal(true);
  };

  // Handle edit event - route to correct modal based on type
  const handleEditEvent = (event: TimelineEvent) => {
    if (event.type.startsWith("transport:")) {
      setEditingTransport(event);
      setTransportModalDate(undefined);
      setShowTransportModal(true);
    } else {
      setEditingEvent(event);
      setEventModalDate(undefined);
      setShowEventModal(true);
    }
  };

  // Handle delete event
  const handleDeleteEvent = async (event: TimelineEvent) => {
    if (!confirm(`Delete "${event.title}"?`)) return;
    try {
      await deleteManualEventMutation.mutateAsync({ id: event.id, event, date: selectedDate() });
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to delete event");
    }
  };

  // Handle date changes - update URL
  const handleDateChange = (date: string) => {
    // After midnight the undated URL may still be showing yesterday.
    const clearDate = date === getToday() && (searchParams.date || selectedDate() === date);
    setSearchParams({ date: clearDate ? undefined : date }, { replace: true });
  };

  // Toggle map pane - update URL
  const toggleMapPane = () => {
    setSearchParams({ map: showMapPane() ? undefined : "true" }, { replace: true });
  };

  // Close map pane - update URL
  const closeMapPane = () => {
    setSearchParams({ map: undefined }, { replace: true });
  };

  // Toggle summary pane - update URL
  const toggleSummaryPane = () => {
    setSearchParams({ summary: showSummaryPane() ? undefined : "true" }, { replace: true });
  };

  // Close summary pane - update URL
  const closeSummaryPane = () => {
    setSearchParams({ summary: undefined }, { replace: true });
  };

  // Toggle journal pane - update URL
  const toggleJournalPane = () => {
    setSearchParams({ journal: showJournalPane() ? undefined : "true" }, { replace: true });
  };

  // Close journal pane - update URL
  const closeJournalPane = () => {
    setSearchParams({ journal: undefined }, { replace: true });
  };

  // Handle map marker click - highlight event in timeline
  const phone = createPhoneWidth();
  const handleMapEventClick = (eventId: number) => {
    if (phone()) closeMapPane();
    setLocalHighlightId(eventId);
    // Clear highlight after a delay so it can be re-triggered
    setTimeout(() => setLocalHighlightId(undefined), 2000);
  };

  // Add a conversation pane (no-op if one for the same conversation is already open)
  const addConversationPane = (conversationId: string, title: string, source: string, sourceAccount?: string, focusEventId?: number) => {
    const existing = conversationPanes().find(
      p =>
        p.conversationId === conversationId &&
        p.conversationSource === source &&
        p.conversationSourceAccount === sourceAccount
    );
    if (existing) return;
    const newPane: TimelineConversationPane = {
      id: generatePaneId(),
      conversationId,
      conversationTitle: title,
      conversationSource: source,
      conversationSourceAccount: sourceAccount,
      focusEventId,
    };
    setConversationPanes([...conversationPanes(), newPane]);
  };

  // When the URL hash highlights a message event (e.g. someone landed via
  // /event/<id>), auto-open the corresponding conversation pane scrolled to
  // that event. Tracks last-handled id so we don't re-trigger on unrelated
  // re-renders.
  let lastAutoOpened: number | undefined;
  createEffect(() => {
    const id = hashHighlightId();
    if (!id || id === lastAutoOpened) return;
    lastAutoOpened = id;

    fetchEvent(id).then((event) => {
      if (!event || !event.conversation_id || !event.title || !event.type?.startsWith("message")) return;
      const alreadyOpen = conversationPanes().some(
        (p) =>
          p.conversationSource === event.source &&
          p.conversationId === event.conversation_id &&
          (p.conversationSourceAccount ?? undefined) === (event.source_account ?? undefined),
      );
      if (alreadyOpen) return;
      addConversationPane(event.conversation_id, event.title, event.source, event.source_account ?? undefined, event.id);
    }).catch((err) => {
      console.warn("[TimelineView] Failed to auto-open pane for event", id, err);
    });
  });

  // Remove a conversation pane
  const removeConversationPane = (paneId: string) => {
    setConversationPanes(conversationPanes().filter(p => p.id !== paneId));
  };

  // Handle opening a conversation - adds it as a pane
  const handleOpenInPane = (event: TimelineEvent) => {
    const title = event.conversation_title || event.title || event.ai_project;
    if (!event.conversation_id || !title) return;
    addConversationPane(
      event.conversation_id,
      title,
      event.source,
      event.source_account || undefined,
      event.id
    );
  };

  const stepDay = (direction: -1 | 1) => {
    const current = new Date(selectedDate());
    current.setUTCDate(current.getUTCDate() + direction);
    handleDateChange(current.toISOString().slice(0, 10));
  };

  // Keyboard navigation
  const handleKeyDown = (e: KeyboardEvent) => {
    // MapLibre prevents default for panning but not for Shift+Arrow rotation.
    if (e.defaultPrevented || (e.shiftKey && e.key.startsWith("Arrow") && e.target instanceof HTMLCanvasElement)) return;

    // Don't capture if user is typing in an input
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return;
    }

    // Don't capture if a dialog is open (let dialog handle its own keys)
    if (showGoToDateDialog() || showHelpDialog() || showEventModal() ||
      (e.target instanceof Element && e.target.closest('[role="dialog"]'))) {
      return;
    }

    if (e.key === "ArrowLeft" || (e.key === "p" && !e.metaKey && !e.ctrlKey)) {
      e.preventDefault();
      stepDay(-1);
    } else if (canGoNext() && (e.key === "ArrowRight" || (e.key === "n" && !e.metaKey && !e.ctrlKey))) {
      e.preventDefault();
      stepDay(1);
    } else if (e.key === "t" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      handleDateChange(getToday());
    } else if (e.key === "g" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      setShowGoToDateDialog(true);
    } else if (e.key === "?" || (e.key === "/" && e.shiftKey)) {
      e.preventDefault();
      setShowHelpDialog(true);
    } else if (e.key === "m" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      toggleMapPane();
    } else if (e.key === "s" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      toggleSummaryPane();
    } else if (e.key === "j" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      toggleJournalPane();
    }
  };

  createEffect(() => {
    // The midnight timer may still be pending after the device wakes.
    window.addEventListener("focus", refreshToday);
    document.addEventListener("visibilitychange", refreshToday);
    document.addEventListener("keydown", handleKeyDown);
    onCleanup(() => {
      window.removeEventListener("focus", refreshToday);
      document.removeEventListener("visibilitychange", refreshToday);
      document.removeEventListener("keydown", handleKeyDown);
    });
  });

  // Panes open beside the day; app.css (.day-page) lays them out from this count.
  const paneCount = () => conversationPanes().length + (showMapPane() ? 1 : 0) + (showSummaryPane() ? 1 : 0) + (showJournalPane() ? 1 : 0);

  return (
    <div class="day-page h-full flex" style={{ "--panes": paneCount() }} data-panes-open={paneCount() > 0 || undefined}>
      {/* Date sidebar: gives its width to the panes while any is open */}
      <aside aria-label="Date navigation" class="day-page-side hidden shrink-0 lg:block" inert={paneCount() > 0}>
        <div class="h-full w-72">
          <DateSidebar
            selectedDate={selectedDate()}
            onSelectDate={handleDateChange}
          />
        </div>
      </aside>

      {/* Main content area with timeline, map, and conversation panes */}
      <div class="flex-1 min-w-0 flex overflow-x-auto">
        {/* Timeline pane */}
        <div
          class="day-page-day border-r border-border md:border-l max-md:w-full max-md:shrink-0"
          classList={{ "hidden md:block": paneCount() > 0 }}
        >
          <DayTimeline
            date={selectedDate()}
            highlightEventId={highlightEventId()}
            onOpenConversation={openConversation}
            onOpenInWorkspace={handleOpenInPane}
            onPreviousDay={() => stepDay(-1)}
            onNextDay={canGoNext() ? () => stepDay(1) : undefined}
            onOpenDatePicker={() => setShowGoToDateDialog(true)}
            dayMap={dayMap}
            showMapToggle
            isMapOpen={showMapPane()}
            onToggleMap={toggleMapPane}
            showSummaryToggle
            isSummaryOpen={showSummaryPane()}
            onToggleSummary={toggleSummaryPane}
            showJournalToggle
            isJournalOpen={showJournalPane()}
            onToggleJournal={toggleJournalPane}
            onAddEvent={handleAddEvent}
            onAddTransport={handleAddTransport}
            onEditEvent={handleEditEvent}
            onDeleteEvent={handleDeleteEvent}
          />
        </div>

        {/* Journal pane */}
        <Show when={showJournalPane()}>
          <div class="day-page-pane border-r border-border max-md:last:border-r-0 max-md:w-full max-md:shrink-0">
            <JournalPane
              date={selectedDate()}
              onClose={closeJournalPane}
            />
          </div>
        </Show>

        {/* Summary pane */}
        <Show when={showSummaryPane()}>
          <div class="day-page-pane border-r border-border max-md:last:border-r-0 max-md:w-full max-md:shrink-0">
            <SummaryPane
              date={selectedDate()}
              onClose={closeSummaryPane}
            />
          </div>
        </Show>

        {/* Map pane */}
        <Show when={showMapPane()}>
          <div class="day-page-pane border-r border-border max-md:last:border-r-0 max-md:w-full max-md:shrink-0">
            <MapPane
              date={selectedDate()}
              journeys={day().journeys()}
              focus={day().focus()}
              onShowAll={() => day().setFocus(undefined)}
              onClose={closeMapPane}
              onEventClick={handleMapEventClick}
            />
          </div>
        </Show>

        {/* Conversation panes */}
        <For each={conversationPanes()}>
          {(pane) => (
            <div class="day-page-pane border-r border-border max-md:last:border-r-0 max-md:w-full max-md:shrink-0">
              <ConversationPane
                pane={pane}
                onClose={() => removeConversationPane(pane.id)}
              />
            </div>
          )}
        </For>
      </div>

      {/* Dialogs */}
      <GoToDateDialog
        isOpen={showGoToDateDialog()}
        currentDate={selectedDate()}
        onClose={() => setShowGoToDateDialog(false)}
        onSelectDate={handleDateChange}
      />
      <KeyboardShortcutsDialog
        isOpen={showHelpDialog()}
        onClose={() => setShowHelpDialog(false)}
      />

      {/* Manual Event Modal */}
      <ManualEventModal
        isOpen={showEventModal()}
        onClose={() => {
          setShowEventModal(false);
          setEventModalDate(undefined);
          setEditingEvent(undefined);
        }}
        defaultDate={eventModalDate()}
        editEvent={editingEvent()}
        onSuccess={() => {
          setShowEventModal(false);
          setEventModalDate(undefined);
          setEditingEvent(undefined);
        }}
      />

      {/* Transport Event Modal */}
      <TransportEventModal
        isOpen={showTransportModal()}
        onClose={() => {
          setShowTransportModal(false);
          setTransportModalDate(undefined);
          setEditingTransport(undefined);
        }}
        defaultDate={transportModalDate()}
        editEvent={editingTransport()}
        onSuccess={() => {
          setShowTransportModal(false);
          setTransportModalDate(undefined);
          setEditingTransport(undefined);
        }}
      />
    </div>
  );
}
