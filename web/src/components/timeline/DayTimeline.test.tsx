import { fireEvent, render } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createSignal, Suspense } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import DayTimeline from "./DayTimeline";
import { fetchDayEvents, fetchDayHealth } from "../../lib/api";
import { clearHiddenSources, toggleHiddenSource } from "../../lib/hiddenSourcesStore";
import type { TimelineEvent } from "../../lib/types";

const navigate = vi.fn();

vi.mock("@solidjs/router", () => ({
  useNavigate: () => navigate,
}));

vi.mock("../../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...actual,
    fetchDayEvents: vi.fn(() => new Promise(() => {})), // never resolves
    fetchDayHealth: vi.fn(() => new Promise(() => {})),
  };
});

describe("DayTimeline", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("renders the day header immediately while events are still loading", async () => {
    const onOpenDatePicker = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { findByText, getByRole, getByText, getByTitle, queryByText } = render(() => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Loading route...</div>}>
          <DayTimeline
            date="2026-07-07"
            onOpenDatePicker={onOpenDatePicker}
            showJournalToggle
            isJournalOpen={false}
            showSummaryToggle
            isSummaryOpen
            showMapToggle
            isMapOpen={false}
          />
        </Suspense>
      </QueryClientProvider>
    ));

    // Header chrome (date title, prev/next controls) renders without waiting
    // for the day events query to resolve.
    expect(getByText("Tuesday, July 7, 2026")).toBeInTheDocument();
    expect(getByTitle("Previous day")).toBeInTheDocument();
    expect(getByTitle("Next day")).toBeInTheDocument();
    expect(queryByText("Loading route...")).not.toBeInTheDocument();
    fireEvent.click(getByRole("button", { name: "Choose date, currently Tuesday, July 7, 2026" }));
    expect(onOpenDatePicker).toHaveBeenCalledOnce();
    expect(getByRole("button", { name: "Show journal" })).toHaveAttribute("aria-pressed", "false");
    expect(getByRole("button", { name: "Hide AI summary" })).toHaveAttribute("aria-pressed", "true");
    expect(getByRole("button", { name: "Show map" })).toHaveAttribute("aria-pressed", "false");

    // The event count in the header hasn't resolved yet (no full-page
    // fallback), but the timeline content area shows a loading affordance.
    expect(queryByText(/\d+ events/)).not.toBeInTheDocument();
    expect(await findByText("Loading events...")).toBeInTheDocument();
  });

  it("shows a recorded call inside its recording's card, unless either source is hidden", async () => {
    const base = {
      source_id: null, source_account: "owner", end_timestamp: null, latitude: null, longitude: null, location_name: null,
      tags: null, imported_at: "2026-07-07T12:00:00.000Z", import_batch: null, conversation_id: null, content: null,
    };
    const recordingEvent: TimelineEvent = {
      ...base, id: 1, source: "call-recordings", type: "recording:unknown", timestamp: "2026-07-07T12:00:05.000Z",
      end_timestamp: "2026-07-07T12:10:00.000Z", duration_ms: 595_000, title: "Alice", people: JSON.stringify(["phone:+447700900123"]),
      raw_data: JSON.stringify({ file: "phone_20260707-130005.amr", app: "phone", start_precision_s: 1, number: null, playable: false, unplayable_reason: null }),
    };
    const callEvent: TimelineEvent = {
      ...base, id: 2, source: "phone", type: "call:outgoing", timestamp: "2026-07-07T12:00:00.000Z", duration_ms: 600_000,
      title: "Alice", content: "10m 0s", people: JSON.stringify(["phone:owner", "phone:+447700900123"]), raw_data: "{}", conversation_id: "+447700900123",
    };
    vi.mocked(fetchDayEvents).mockResolvedValue({
      date: "2026-07-07",
      centerTimestamp: "2026-07-07T12:00:00.000Z",
      events: [callEvent, recordingEvent],
      callLinks: { 1: [callEvent] },
      summary: { totalEvents: 2, bySource: [], byType: [], timeRange: { earliest: null, latest: null } },
    });
    vi.mocked(fetchDayHealth).mockResolvedValue({
      date: "2026-07-07", hasData: false, healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0,
    });
    // Identity names are not what this checks.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ resolved: {} }), { status: 200 })));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { findByTitle, container, queryByTitle } = render(() => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Loading route...</div>}>
          <DayTimeline date="2026-07-07" onOpenDatePicker={() => {}} />
        </Suspense>
      </QueryClientProvider>
    ));
    try {
      expect(await findByTitle("Open the conversation this call belongs to")).toBeInTheDocument();
      expect(container.querySelector("#event-2")).toBeNull();

      toggleHiddenSource("phone");
      expect(queryByTitle("Open the conversation this call belongs to")).toBeNull();
      expect(container.querySelector("#event-1")).not.toBeNull();

      toggleHiddenSource("phone");
      toggleHiddenSource("call-recordings");
      expect(container.querySelector("#event-1")).toBeNull();
      expect(container.textContent).toContain("Alice");
    } finally {
      clearHiddenSources();
      vi.unstubAllGlobals();
    }
  });

  it("shows Jellyfin plays one entry per item, without brief plays unless one was opened", async () => {
    const play = (id: number, item: string, time: string, seconds: number, open = seconds): TimelineEvent => ({
      id, source: "jellyfin", source_id: `session/${id}`, source_account: "owner", type: "jellyfin:episode",
      timestamp: `2026-07-07T${time}:00.000Z`, end_timestamp: null, duration_ms: seconds * 1000,
      title: `Lantern Row - ${item}`, content: null, latitude: null, longitude: null, location_name: null, people: null,
      tags: null, imported_at: "2026-07-07T23:00:00.000Z", import_batch: null, conversation_id: null,
      raw_data: JSON.stringify({ session: { ItemId: item.padEnd(32, "0"), PlayDuration: String(open) } }),
    });
    const events = [
      play(1, "a", "19:00", 1320, 3000),
      play(2, "b", "19:30", 300),
      play(3, "b", "19:36", 20),
      play(4, "b", "19:37", 900),
      play(5, "c", "19:55", 1200),
      play(6, "b", "20:20", 600),
      play(7, "a", "23:40", 10),
      play(8, "c", "23:41", 12),
      play(9, "d", "20:40", 30),
      play(10, "e", "20:41", 29),
      // Another viewer's play of b right after the first viewer's is not one of their sittings.
      { ...play(11, "b", "19:52", 120), source_account: "guest" },
      // The same viewer's next sitting, from the activity log, which stores the account lowercased.
      { ...play(12, "c", "20:16", 120), source_account: "OWNER" },
    ];
    vi.mocked(fetchDayEvents).mockResolvedValue({
      date: "2026-07-07",
      centerTimestamp: "2026-07-07T12:00:00.000Z",
      events,
      callLinks: {},
      summary: { totalEvents: events.length, bySource: [], byType: [], timeRange: { earliest: null, latest: null } },
    });
    vi.mocked(fetchDayHealth).mockResolvedValue({
      date: "2026-07-07", hasData: false, healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { findByText, container, getAllByLabelText } = render(() => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={null}>
          <DayTimeline date="2026-07-07" onOpenDatePicker={() => {}} highlightEventId={3} />
        </Suspense>
      </QueryClientProvider>
    ));

    expect(await findByText("9 plays")).toBeInTheDocument();
    // Three plays of b in a row are one entry listing its sittings; the later b stays separate.
    expect([...container.querySelectorAll("span")].filter((el) => el.textContent === "Lantern Row - b")).toHaveLength(3);
    const sittings = getAllByLabelText("Sittings");
    expect(sittings).toHaveLength(2);
    expect(sittings[0].querySelectorAll("li")).toHaveLength(3);
    // The 20-second play stays because it was opened; the late session of brief plays is gone.
    expect(container.querySelector("#event-3")).not.toBeNull();
    expect(container.querySelector("#event-7")).toBeNull();
    expect(container.querySelector("#event-8")).toBeNull();
    // Play 1 was open 50 minutes and cut to the item's runtime, so the session total is a ceiling too.
    expect(container.textContent).toContain("up to 22m");
    expect(container.textContent).toContain("up to 1h 16m");
    // 30 seconds is shown, in seconds; 29 is not.
    expect(container.querySelector("#event-9")?.textContent).toContain("30s");
    expect(container.querySelector("#event-10")).toBeNull();
  });

  describe("scrolling to the highlighted event", () => {
    const note = (id: number, time: string): TimelineEvent => ({
      id, source: "manual", source_id: `n${id}`, source_account: null, type: "note",
      timestamp: `2026-07-07T${time}:00.000Z`, end_timestamp: null, duration_ms: null,
      title: `Note ${id}`, content: null, latitude: null, longitude: null, location_name: null, people: null,
      tags: null, imported_at: "2026-07-07T23:00:00.000Z", import_batch: null, conversation_id: null, raw_data: "{}",
    });

    function renderDay(highlight: () => number | undefined) {
      const events = [note(1, "09:00"), note(2, "12:00")];
      vi.mocked(fetchDayEvents).mockResolvedValue({
        date: "2026-07-07",
        centerTimestamp: "2026-07-07T12:00:00.000Z",
        events,
        callLinks: {},
        summary: { totalEvents: events.length, bySource: [], byType: [], timeRange: { earliest: null, latest: null } },
      });
      vi.mocked(fetchDayHealth).mockResolvedValue({
        date: "2026-07-07", hasData: false, healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0,
      });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return render(() => (
        <QueryClientProvider client={queryClient}>
          <Suspense fallback={null}>
            <DayTimeline date="2026-07-07" onOpenDatePicker={() => {}} highlightEventId={highlight()} />
          </Suspense>
        </QueryClientProvider>
      ));
    }

    // Lets the mocked fetches resolve and the day render, short of the 100ms scroll delay.
    async function settle(container: HTMLElement) {
      for (let i = 0; i < 20 && !container.querySelector("#event-2"); i++) await vi.advanceTimersByTimeAsync(1);
      expect(container.querySelector("#event-2")).not.toBeNull();
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("scrolls to the highlighted event once the day has rendered", async () => {
      vi.useFakeTimers();
      const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
      const { container } = renderDay(() => 2);
      await settle(container);
      expect(scroll).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(100);
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toBe(container.querySelector("#event-2"));
    });

    it("does not scroll after the day is closed or the highlight moves on", async () => {
      vi.useFakeTimers();
      const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
      const [highlight, setHighlight] = createSignal<number | undefined>(2);
      const { container, unmount } = renderDay(highlight);
      await settle(container);

      setHighlight(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(scroll.mock.contexts).toEqual([container.querySelector("#event-1")]);

      setHighlight(2);
      unmount();
      await vi.advanceTimersByTimeAsync(200);
      expect(scroll).toHaveBeenCalledTimes(1);
    });
  });
});
