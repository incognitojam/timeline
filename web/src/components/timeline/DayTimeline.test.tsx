import { fireEvent, render, waitFor, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createSignal, Suspense } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Journey } from "../map/RouteOutline";
import DayTimeline from "./DayTimeline";
import { fetchDayEvents, fetchDayHealth } from "../../lib/api";
import { clearHiddenSources, toggleHiddenSource } from "../../lib/hiddenSourcesStore";
import { clearCache, populateCacheFromParticipants } from "../../lib/identities";
import { queryKeys } from "../../lib/queries";
import { formatTime } from "../../lib/format";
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

  it("only offers visible journeys from the current day, even while the next day loads", async () => {
    const [date, setDate] = createSignal("2026-07-07");
    const timestamp = `${date()}T10:00:00Z`;
    const drive = {
      id: 2, source: "comma", source_id: "example-drive", source_account: null, type: "drive",
      timestamp, end_timestamp: null, duration_ms: null, title: "5 mi", content: null,
      latitude: null, longitude: null, location_name: null, people: null, tags: null,
      raw_data: "{}", imported_at: timestamp, import_batch: null, conversation_id: null,
    };
    const walk = {
      ...drive, id: 1, source: "google-health", source_id: "example-walk", type: "exercise", title: "Walk",
      raw_data: JSON.stringify({ exercise: { exerciseMetadata: { hasGps: true } } }),
    };
    const day = {
      date: date(), centerTimestamp: timestamp, events: [walk, drive],
      summary: { totalEvents: 2, bySource: [], byType: [], timeRange: { earliest: timestamp, latest: timestamp } },
    };
    const next = Promise.withResolvers<Awaited<ReturnType<typeof fetchDayEvents>>>();
    vi.mocked(fetchDayEvents).mockResolvedValueOnce(day).mockReturnValueOnce(next.promise);
    const load = vi.fn(async () => Response.json({ tracks: [[[1, 2], [3, 4]]] }));
    vi.stubGlobal("fetch", load);
    const journeys = new Set<Journey>();
    const dayMap = {
      open: vi.fn(),
      register(item: Journey) {
        journeys.add(item);
        return () => journeys.delete(item);
      },
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      const view = render(() => (
        <QueryClientProvider client={client}>
          <DayTimeline date={date()} dayMap={dayMap} onOpenDatePicker={() => {}} />
        </QueryClientProvider>
      ));
      fireEvent.click(await view.findByRole("button", { name: "Show workout on map" }));
      fireEvent.click(await view.findByRole("button", { name: "Show drive on map" }));
      expect(dayMap.open.mock.calls).toEqual([[1], [2]]);
      expect(load).toHaveBeenCalledTimes(2);
      expect(journeys.size).toBe(2);
      toggleHiddenSource("comma");
      await waitFor(() => expect([...journeys].map(item => item.id)).toEqual([1]));
      setDate("2026-07-08");
      await waitFor(() => expect(journeys.size).toBe(0));
      expect(view.getByRole("button", { name: "Show workout on map" })).toBeDisabled();
      next.resolve({ ...day, date: date(), events: [] });
      expect(await view.findByText("No events for this day")).toBeVisible();
      expect(journeys.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      clearHiddenSources();
    }
  });

  it("shows the day while vitals are loading and adds them when ready", async () => {
    const date = "2026-07-07";
    vi.mocked(fetchDayEvents).mockResolvedValueOnce({
      date, centerTimestamp: `${date}T12:00:00Z`, events: [],
      summary: { totalEvents: 0, bySource: [], byType: [], timeRange: { earliest: null, latest: null } },
    });
    const health = Promise.withResolvers<Awaited<ReturnType<typeof fetchDayHealth>>>();
    vi.mocked(fetchDayHealth).mockReturnValueOnce(health.promise);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { findByText, queryByText } = render(() => (
      <QueryClientProvider client={client}>
        <DayTimeline date={date} onOpenDatePicker={() => {}} />
      </QueryClientProvider>
    ));
    expect(await findByText("No events for this day")).toBeInTheDocument();
    expect(queryByText("Vitals")).not.toBeInTheDocument();
    health.resolve({
      date, hasData: true, healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0,
      activity: { steps: 123, caloriesOut: 45, activeMinutes: 6 },
    });
    expect(await findByText("Vitals")).toBeInTheDocument();
  });

  it.each([
    ["phone", "call:outgoing", "Outgoing call • 45m"],
    ["whatsapp", "message:dm:call", "Call • 45m"],
    ["facebook", "message:call", "Call • 45m"],
  ])("shows late audio on the %s call unless either source is hidden", async (source, type, summary) => {
    const base = {
      source_id: null, source_account: "owner", end_timestamp: null, latitude: null, longitude: null, location_name: null,
      tags: null, imported_at: "2026-07-07T12:00:00.000Z", import_batch: null, conversation_id: null, content: null,
    };
    const recordingEvent: TimelineEvent = {
      ...base, id: 1, source: "call-recordings", type: "recording:unknown", timestamp: "2026-07-07T12:00:00.000Z",
      end_timestamp: "2026-07-07T12:15:00.000Z", duration_ms: 900_000, title: "Alice", people: JSON.stringify(["phone:+447700900123"]),
      raw_data: JSON.stringify({ file: "phone_20260707-130005.amr", app: source, start_precision_s: 1, number: null, playable: true, unplayable_reason: null }),
    };
    const callEvent: TimelineEvent = {
      ...base, id: 2, source, type, timestamp: "2026-07-07T11:30:00.000Z",
      end_timestamp: recordingEvent.end_timestamp, duration_ms: 2_700_000,
      title: "+447700900123", content: "45m 0s", people: JSON.stringify(["phone:owner", "phone:+447700900123"]), raw_data: "{}", conversation_id: "+447700900123",
    };
    const day = {
      date: "2026-07-07",
      centerTimestamp: "2026-07-07T12:00:00.000Z",
      events: [callEvent, { ...callEvent, id: 3, type: "message:dm", timestamp: "2026-07-07T11:31:00.000Z" }, recordingEvent],
      callLinks: { 1: [callEvent] },
      callRecordings: { 2: [recordingEvent] },
      summary: { totalEvents: 3, bySource: [], byType: [], timeRange: { earliest: null, latest: null } },
    };
    vi.mocked(fetchDayEvents).mockResolvedValue(day);
    vi.mocked(fetchDayHealth).mockResolvedValue({
      date: "2026-07-07", hasData: false, healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0,
    });
    populateCacheFromParticipants({
      "phone:+447700900123": { name: "Alice", contactId: null, avatarUrl: null, isSelf: false },
    });
    const unexpectedFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      if (url === "/api/contacts?") return Response.json({ contacts: [] });
      if (url === "/api/identities/resolve") return Response.json({ resolved: {} });
      if (url === "/api/call-recordings/1/waveform") {
        return Response.json({ durationMs: recordingEvent.duration_ms, peaks: [0.1, 0.5], markers: [] });
      }
      return unexpectedFetch(url, init);
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const open = vi.fn();
    const { findByRole, findAllByTitle, container, queryByText, unmount } = render(() => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={<div>Loading route...</div>}>
          <DayTimeline date="2026-07-07" onOpenDatePicker={() => {}} onOpenInWorkspace={open} highlightEventId={1} />
        </Suspense>
      </QueryClientProvider>
    ));
    try {
      const play = await findByRole("button", { name: "Play recording, 15:00 long" });
      const call = container.querySelector<HTMLElement>("#event-2");
      if (!call) throw new Error("Missing call card");
      expect(call).toContainElement(play);
      expect(call).toContainElement(await findByRole("slider", { name: "Seek recording" }));
      const card = within(call);
      expect(card.getByRole("link", { name: "Open recording →" })).toHaveAttribute("href", "/recordings?id=1");
      expect(card.queryByText(/Link to contact|Transcribe|Transcript/)).toBeNull();
      expect(call.querySelector(".ring-ring")).not.toBeNull();
      expect(call).toHaveTextContent(summary);
      expect(call).toHaveTextContent("Alice");
      expect(call).not.toHaveTextContent("owner");
      expect(call).toHaveTextContent(formatTime(callEvent.timestamp));
      expect(call).toHaveTextContent(`Recording starts at ${formatTime(recordingEvent.timestamp)}`);
      const audio = call.querySelector("audio");
      expect(audio).toHaveAttribute("src", "/api/call-recordings/1/audio");
      expect(container.querySelector("#event-1")).toBeNull();
      populateCacheFromParticipants({
        "phone:+447700900123": { name: "Alice", contactId: 7, avatarUrl: null, isSelf: false },
      });
      expect(card.getByText("Alice")).toHaveAttribute("href", "/contacts?id=7");
      expect(card.queryByText("Change")).toBeNull();
      expect(open).not.toHaveBeenCalled();
      expect(call.querySelector("audio")).toBe(audio);
      fireEvent.click(card.getByRole("button", { name: /45m.*Alice/ }));
      expect(open).toHaveBeenCalledWith(callEvent);

      toggleHiddenSource(source);
      expect(container.querySelector("#event-2")).toBeNull();
      expect(container.querySelector("#event-1 audio")).not.toBeNull();

      toggleHiddenSource(source);
      toggleHiddenSource("call-recordings");
      expect(container.querySelector("audio")).toBeNull();
      expect(within(container).queryByRole("slider", { name: "Seek recording" })).toBeNull();
      expect(queryByText(summary)).toBeInTheDocument();

      toggleHiddenSource("call-recordings");
      populateCacheFromParticipants({
        "contact:9:recording": { name: "Bob", contactId: 9, avatarUrl: null, isSelf: false },
      });
      const corrected = { ...recordingEvent, people: JSON.stringify(["phone:+447700900123", "contact:9:recording"]) };
      queryClient.setQueryData(queryKeys.dayEvents({ date: day.date }), {
        ...day, events: [callEvent, corrected], callRecordings: { 2: [corrected] },
      });
      const bob = await findByRole("link", { name: "Bob" });
      const correctedCard = bob.closest<HTMLElement>("#event-2");
      if (!correctedCard) throw new Error("Missing corrected call card");
      expect(within(correctedCard).getByText("Alice")).toBeVisible();
      expect(bob).toHaveAttribute("href", "/contacts?id=9");
      expect(within(correctedCard).queryByText(/Change|Unlink/)).toBeNull();

      const second = { ...callEvent, id: 4, timestamp: "2026-07-07T11:35:00.000Z" };
      queryClient.setQueryData(queryKeys.dayEvents({ date: day.date }), {
        ...day, events: [callEvent, second, recordingEvent], callRecordings: {}, callLinks: { 1: [callEvent, second] },
      });
      expect(await findAllByTitle("Open the conversation this call belongs to")).toHaveLength(2);
      const standalone = await findByRole("button", { name: "Play recording, 15:00 long" });
      expect(container.querySelector("#event-1")).toContainElement(standalone);
      expect(container.querySelector("#event-1")).toContainElement(await findByRole("slider", { name: "Seek recording" }));
      expect(container.querySelectorAll("audio")).toHaveLength(1);
      expect(container.querySelector("#event-2 .ring-ring")).toBeNull();
    } finally {
      unmount();
      clearCache();
      clearHiddenSources();
      vi.unstubAllGlobals();
    }
  });

  it("filters Discord by the authors of each exchange and can reveal a day of hidden cards", async () => {
    const message = (id: number, title: string, guild = "10", author = "2"): TimelineEvent => ({
      id, source: "discord", source_id: String(id), source_account: "1", type: "message:guild",
      timestamp: `2026-07-07T10:${String(id).padStart(2, "0")}:00Z`, end_timestamp: null, duration_ms: null,
      title, conversation_id: title, content: null, latitude: null, longitude: null, location_name: null,
      people: JSON.stringify([`discord:${author}`, "discord:1"]), tags: null,
      imported_at: "2026-07-07T23:00:00Z", import_batch: null,
      raw_data: JSON.stringify({
        _channel: { guild_id: guild }, mentions: [{ id: "1" }],
        reactions: [{ emoji: { name: "👍" }, count: 1, me: true }],
      }),
    });
    const events = [
      message(1, "General"), message(2, "General", "10", "1"), message(3, "General"),
      message(4, "Thread"), message(5, "Thread"), message(6, "Muted", "20", "1"),
      message(7, "Unconfigured", "30"), { ...message(8, "Direct", "20"), type: "message:dm" },
      { ...message(9, "Voice", "20"), type: "message:guild:call" },
      { ...message(10, "Legacy"), source_account: "archive" },
      { ...message(11, "General"), timestamp: "2026-07-07T17:00:00Z" },
      { ...message(12, "General", "10", "1"), source_account: "2" },
    ];
    const [date, setDate] = createSignal("2026-07-07");
    const [highlight, setHighlight] = createSignal<number>();
    const nextDay = Promise.withResolvers<void>();
    vi.mocked(fetchDayEvents).mockImplementation(async ({ date = "" }) => {
      if (date === "2026-07-08") await nextDay.promise;
      const rows = date === "2026-07-07" ? events : [{ ...message(13, "Next day"), timestamp: `${date}T10:00:00Z` }];
      return {
        date, centerTimestamp: `${date}T12:00:00Z`, events: rows, discordTimeline: { "10": "participating", "20": "never" },
        summary: { totalEvents: rows.length, bySource: [{ source: "discord", count: rows.length }], byType: [], timeRange: { earliest: null, latest: null } },
      };
    });
    vi.mocked(fetchDayHealth).mockResolvedValue({
      date: date(), hasData: false, healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0,
    });
    populateCacheFromParticipants({
      "discord:1": { name: "Alice", contactId: null, avatarUrl: null, isSelf: true },
      "discord:2": { name: "Bob", contactId: null, avatarUrl: null, isSelf: false },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { findByRole, getByRole, getAllByText, getByText, queryByText, container } = render(() => (
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={null}>
          <DayTimeline date={date()} onOpenDatePicker={() => {}} highlightEventId={highlight()} />
        </Suspense>
      </QueryClientProvider>
    ));
    try {
      const general = await findByRole("button", { name: /General, 3 messages/ });
      expect(getAllByText("General")).toHaveLength(1);
      for (const label of ["Unconfigured", "Direct", "Legacy"]) expect(getByText(label)).toBeInTheDocument();
      expect(container.querySelector("#event-9")).toBeInTheDocument();
      expect(queryByText("Thread")).toBeNull();
      expect(queryByText("Muted")).toBeNull();
      expect(queryByText(/hidden Discord/)).toBeNull();
      const filter = getByRole("button", { name: /^Filter sources/ });
      expect(filter).toHaveAccessibleDescription("Include 4 hidden Discord chats");
      fireEvent.click(filter);
      expect(getByText("This day only")).toBeInTheDocument();
      const include = getByRole("menuitemcheckbox", { name: "Include 4 hidden Discord chats" });
      expect(include).toHaveAttribute("aria-checked", "false");
      fireEvent.click(include);
      expect(include).toHaveAttribute("aria-checked", "true");
      expect(filter).not.toHaveAttribute("aria-description");
      expect(getByText("Muted")).toBeInTheDocument();
      expect(getAllByText("General")).toHaveLength(3);
      expect(general).toBeInTheDocument();
      fireEvent.click(include);
      expect(queryByText("Thread")).toBeNull();
      setHighlight(5);
      expect(getByRole("button", { name: /Thread, 2 messages/ })).toBeInTheDocument();
      expect(fetchDayEvents).toHaveBeenCalledOnce();
      fireEvent.click(getByRole("menuitemcheckbox", { name: "Include 3 hidden Discord chats" }));
      setDate("2026-07-08");
      await vi.waitFor(() => expect(include).toBeDisabled());
      nextDay.resolve();
      const reveal = await findByRole("button", { name: "Show 1 hidden Discord chat" });
      expect(getByRole("menuitemcheckbox", { name: "Include 1 hidden Discord chat" })).toHaveAttribute("aria-checked", "false");
      expect(queryByText("Next day")).toBeNull();
      expect(queryByText("No events for this day")).toBeNull();
      fireEvent.click(reveal);
      expect(getByText("Next day")).toBeInTheDocument();
      expect(queryByText("Show 1 hidden Discord chat")).toBeNull();
      fireEvent.click(filter);
      expect(getByRole("menuitemcheckbox", { name: "Include 1 hidden Discord chat" })).toHaveAttribute("aria-checked", "true");
      fireEvent.click(getByRole("menuitemcheckbox", { name: /^Discord/ }));
      expect(queryByText("This day only")).toBeNull();
      expect(queryByText("Next day")).toBeNull();
      expect(getByText("No events for this day")).toBeInTheDocument();
    } finally {
      clearHiddenSources();
      clearCache();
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
      {
        ...play(13, "f", "12:00", 600), jellyfin_artwork: true,
        raw_data: JSON.stringify({
          start: { ItemId: "f".repeat(32), item: { SeriesName: "Lantern Row", Name: "Low Tide", ParentIndexNumber: 2, IndexNumber: 3 } },
        }),
      },
      play(1, "a", "19:00", 1320, 3000),
      play(2, "b", "19:30", 300),
      play(3, "b", "19:36", 20),
      { ...play(4, "b", "19:37", 900), jellyfin_artwork: true },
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
    const single = container.querySelector("#event-13");
    expect(single).toHaveTextContent("Low Tide");
    expect(single).toHaveTextContent("Lantern Row · S2 E3 · 10m");
    expect(container.querySelectorAll("img")).toHaveLength(2);
    expect(single?.querySelector("img")).toHaveAttribute("src", "/api/events/13/jellyfin-artwork");
    expect(container.querySelector('img[src="/api/events/4/jellyfin-artwork"]')).toBeInTheDocument();
    fireEvent.error(single!.querySelector("img")!);
    expect(single?.querySelector("img")).not.toBeVisible();
    expect(single).toHaveTextContent("Low Tide");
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

    function renderDay(highlight: () => number | undefined, events = [note(1, "09:00"), note(2, "12:00")]) {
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

    it("keeps date-only transactions linkable ahead of timed events and counts each once", async () => {
      vi.useFakeTimers();
      const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
      const { container, getByText } = renderDay(() => 2, [
        note(1, "00:00"),
        { ...note(2, "00:00"), source: "amex", type: "transaction", title: "-£2.50 at Cafe" },
        { ...note(3, "00:00"), source: "bank", type: "transaction", raw_data: '{"transaction":{"time":null}}' },
        { ...note(4, "00:00"), source: "bank", type: "transaction", raw_data: '{"transaction":{"time":"00:00:00"}}' },
      ]);
      await settle(container);
      await vi.advanceTimersByTimeAsync(100);
      expect(getByText("4 events")).toBeInTheDocument();
      expect(getByText("Time unknown").closest("section")).toHaveTextContent("Cafe");
      expect(Array.from(container.querySelectorAll('[id^="event-"]'), el => el.id))
        .toEqual(["event-2", "event-3", "event-1", "event-4"]);
      expect(scroll.mock.contexts[0]).toBe(container.querySelector("#event-2"));
      expect(container.querySelector("#event-2 .ring-ring")).toBeInTheDocument();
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
