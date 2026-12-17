import { fireEvent, render } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { groupEvents } from "@shared/grouping";
import { clearCache, populateCacheFromParticipants } from "../../lib/identities";
import type { TimelineEvent } from "../../lib/types";
import EventGroup from "./EventGroup";

// Format a timestamp exactly like the component so assertions stay
// timezone-agnostic (the component uses the host locale/offset).
function fmt(ts: string): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// Minimal Discord message event. Uses only generic placeholder data.
function makeMessage(overrides: Partial<TimelineEvent>): TimelineEvent {
  return {
    id: 1,
    source: "discord",
    source_id: "msg-1",
    source_account: "user",
    type: "message:group",
    timestamp: "2026-07-10T10:20:00.000Z",
    end_timestamp: null,
    duration_ms: null,
    title: "Example Server #general",
    content: "are we still on for tomorrow?",
    latitude: null,
    longitude: null,
    location_name: null,
    people: JSON.stringify(["Alice"]),
    tags: null,
    raw_data: "{}",
    imported_at: "2026-07-10T10:20:00.000Z",
    import_batch: null,
    conversation_id: "100000000000000001",
    ...overrides,
  };
}

describe("EventGroup conversation cards", () => {
  afterEach(clearCache);

  it("shows each account's WhatsApp group title and opens the original conversation", () => {
    const jid = "120363000000000001@g.us";
    const message = makeMessage({
      source: "whatsapp", title: jid, conversation_id: jid, conversation_title: "Alice, Bob",
    });
    const groups = groupEvents([
      message,
      { ...message, id: 2, source_account: "other", conversation_title: "WhatsApp group", people: null },
    ], { dayTimeline: true });
    expect(groups).toHaveLength(2);
    expect(groups[0].id).not.toBe(groups[1].id);
    const open = vi.fn();
    const { getByText, container } = render(() => (
      <>{groups.map(group => <EventGroup group={group} onOpenInWorkspace={open} />)}</>
    ));
    expect(container.textContent).not.toContain(jid);
    expect(getByText("WhatsApp group")).toBeInTheDocument();
    expect(getByText("Alice")).toBeInTheDocument();
    fireEvent.click(getByText("Alice, Bob"));
    expect(open).toHaveBeenCalledWith(message);
  });

  it("shows a single sender's name only once on an untitled WhatsApp group card", () => {
    const jid = "120363000000000001@g.us";
    const sender = "phone:+447700900001";
    populateCacheFromParticipants({
      [sender]: { name: "Alice", contactId: null, avatarUrl: null, isSelf: false },
    });
    const [group] = groupEvents([makeMessage({
      source: "whatsapp", title: jid, conversation_id: jid, conversation_title: "Alice",
      people: JSON.stringify([sender]),
    })], { dayTimeline: true });
    const { getAllByText } = render(() => <EventGroup group={group} />);
    expect(getAllByText("Alice")).toHaveLength(1);
  });

  it("heads a lone call with the call it was rather than as a conversation", () => {
    const groups = groupEvents([makeMessage({
      source: "phone",
      type: "call:outgoing",
      duration_ms: 0,
      title: "Alice",
      people: JSON.stringify(["phone:owner", "phone:+447700900123"]),
      conversation_id: "+447700900123",
    })]);
    const { container } = render(() => <EventGroup group={groups[0]} />);
    expect(container.textContent).toContain("Outgoing call • no answer");
    expect(container.textContent).not.toContain("conversation");
  });

  it.each([1, 7])("shows a DM name once for %i messages and still opens the conversation", (count) => {
    populateCacheFromParticipants({
      "discord:alice": { name: "Alice", contactId: null, avatarUrl: null, isSelf: false },
    });
    const groups = groupEvents(Array.from({ length: count }, (_, index) => makeMessage({
      id: index + 1,
      source_id: `msg-${index + 1}`,
      type: "message:dm",
      title: "Alice",
      people: JSON.stringify(["discord:alice"]),
      timestamp: new Date(Date.UTC(2026, 6, 10, 10, 20 + index)).toISOString(),
    })));
    const onOpenInWorkspace = vi.fn();
    const { getAllByText, getByRole, container } = render(() => (
      <EventGroup group={groups[0]} onOpenInWorkspace={onOpenInWorkspace} />
    ));

    expect(getAllByText("Alice", { exact: true })).toHaveLength(1);
    if (count > 1) {
      expect(container.textContent).toContain("7 messages");
      expect(container.textContent).toContain(`${fmt(groups[0].timeRange.start!)} - ${fmt(groups[0].timeRange.end!)}`);
    } else {
      expect(container.textContent).not.toContain("1 message");
    }
    fireEvent.click(getByRole("button"));
    expect(onOpenInWorkspace).toHaveBeenCalledWith(groups[0].events[0]);
  });

  it("removes the duplicate participant row when an identity resolves after rendering", () => {
    const groups = groupEvents([makeMessage({
      type: "message:dm", title: "Alice", people: JSON.stringify(["discord:alice"]),
    })]);
    const { getAllByText, queryByText } = render(() => <EventGroup group={groups[0]} />);
    expect(queryByText("alice")).toBeInTheDocument();

    populateCacheFromParticipants({
      "discord:alice": { name: "Alice", contactId: null, avatarUrl: null, isSelf: false },
    });

    expect(queryByText("alice")).not.toBeInTheDocument();
    expect(getAllByText("Alice", { exact: true })).toHaveLength(1);
  });

  it("keeps the participant row when a DM has another sender", () => {
    const groups = groupEvents([
      makeMessage({ id: 1, type: "message:dm", title: "Alice" }),
      makeMessage({ id: 2, source_id: "msg-2", type: "message:dm", title: "Alice", people: JSON.stringify(["Bob"]) }),
    ]);
    const { getByText } = render(() => <EventGroup group={groups[0]} />);
    expect(getByText("Alice, Bob")).toBeInTheDocument();
  });

  it("shows the thread and sender alone for a one-message conversation", () => {
    const groups = groupEvents([makeMessage({})]);
    expect(groups.length).toBe(1);

    const { container } = render(() => <EventGroup group={groups[0]} />);

    expect(container.textContent).toContain("Example Server #general");
    expect(container.textContent).toContain("Alice");
    expect(container.textContent).not.toContain("1 message");
  });

  it("keeps the count and range for a multi-message conversation", () => {
    const groups = groupEvents([
      makeMessage({ id: 1 }),
      makeMessage({ id: 2, source_id: "msg-2", timestamp: "2026-07-10T10:25:00.000Z" }),
    ]);
    expect(groups.length).toBe(1);

    const { container } = render(() => <EventGroup group={groups[0]} />);

    expect(container.textContent).toContain("2 messages");
    expect(container.textContent).toContain(`${fmt("2026-07-10T10:20:00.000Z")} - ${fmt("2026-07-10T10:25:00.000Z")}`);
  });
});

describe("Google Health exercise cards", () => {
  const workout = makeMessage({
    source: "google-health", type: "exercise", source_id: "exercise:1", conversation_id: null,
    timestamp: "2026-01-30T12:14:00-08:00", end_timestamp: "2026-01-30T12:49:00-08:00",
    duration_ms: 2_100_000, people: null, content: null,
  });

  it("shows a detected walk with local times and active minutes excluding pauses", () => {
    const [group] = groupEvents([{ ...workout, title: "Walk", raw_data: JSON.stringify({
      dataSource: { recordingMethod: "PASSIVELY_MEASURED" },
      exercise: {
        exerciseType: "WALKING", activeDuration: "1800s",
        metricsSummary: { distanceMillimeters: 2840000, steps: "3746", averageHeartRateBeatsPerMinute: "106" },
      },
    }) }]);
    const { container } = render(() => <EventGroup group={group} />);
    expect(container).not.toHaveTextContent("Show route");
    for (const text of ["12:14 – 12:49", "Google Health", "Walk", "2.84 km", "30 min walking", "3,746 steps", "106 bpm avg", "Auto-detected"]) {
      expect(container).toHaveTextContent(text);
    }
  });

  it("only loads a GPS route on expansion and recovers on reopen", async () => {
    const [group] = groupEvents([{ ...workout, title: "Walk", raw_data: JSON.stringify({
      exercise: { exerciseType: "WALKING", exerciseMetadata: { hasGps: true } },
    }) }]);
    const load = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ tracks: null }))
      .mockResolvedValueOnce(Response.json({ tracks: [[[179.99, 0], [-179.99, 0]], [[-179.99, 0.01], [-179.98, 0.01]]] }));
    vi.stubGlobal("fetch", load);
    try {
      const view = render(() => <EventGroup group={group} />);
      const toggle = view.getByRole("button", { name: "Show route" });
      expect(load).not.toHaveBeenCalled();
      fireEvent.click(toggle);
      await view.findByText(/Could not load route/);
      fireEvent.click(toggle);
      fireEvent.click(toggle);
      await view.findByText(/Route unavailable/);
      fireEvent.click(toggle);
      fireEvent.click(toggle);
      const outline = await view.findByRole("img", { name: /GPS route/ });
      expect(outline.querySelector("path")?.getAttribute("d")).toMatch(/^M[^M]+M[^M]+$/);
      expect(load).toHaveBeenCalledTimes(3);
      fireEvent.click(toggle);
      expect(outline).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows elapsed time alone when a workout has no summary", () => {
    const [group] = groupEvents([{ ...workout, title: "Yoga", raw_data: '{"exercise":{"exerciseType":"YOGA"}}' }]);
    const { container } = render(() => <EventGroup group={group} />);
    expect(container).toHaveTextContent("Yoga");
    expect(container).toHaveTextContent("35 min");
    expect(container).not.toHaveTextContent(/walking|Auto-detected|steps|bpm|km/);
  });
});

describe("comma.ai drives", () => {
  const event = makeMessage({
    source: "comma", type: "drive", title: "12.4 mi", people: null, content: null, conversation_id: null,
    end_timestamp: "2026-07-10T10:44:00.000Z", duration_ms: 24 * 60_000,
  });
  const [group] = groupEvents([event]);
  const connectUrl = "https://connect.comma.ai/syntheticDemo001/example_trip-2";
  afterEach(() => { vi.unstubAllGlobals(); });

  it("shows a local outline across the date line without joining track gaps", async () => {
    const load = vi.fn().mockResolvedValue(Response.json({
      startPlace: "Riverside", endPlace: "Old Town", connectUrl,
      tracks: [[[179.9, 0], [-179.99, 0]], [], [[-179.95, 0], [-179.9, 0]]],
    }));
    vi.stubGlobal("fetch", load);
    const view = render(() => <EventGroup group={group} />);
    const outline = await view.findByRole("img", { name: /Drive route/ });
    expect(outline.querySelector("path")?.getAttribute("d")).toBe("M20,102L218,102M290,102L380,102");
    expect(view.getByRole("heading")).toHaveTextContent("Riverside → Old Town");
    expect(view.getByText("12.4 mi · 24 min")).toBeInTheDocument();
    expect(view.getByText(`${fmt(String(event.timestamp))} – ${fmt(String(event.end_timestamp))}`)).toBeInTheDocument();
    const link = view.getByRole("link", { name: "Open in Connect" });
    expect(link).toHaveAttribute("href", connectUrl);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(load).toHaveBeenCalledExactlyOnceWith("/api/events/1/drive-route", expect.objectContaining({ credentials: "include" }));
    view.unmount();
    expect(load.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("keeps adjacent drives separate, individually linkable and highlighted by id", async () => {
    const groups = groupEvents([event, {
      ...event, id: 2, timestamp: "2026-07-10T10:45:00.000Z", end_timestamp: "2026-07-10T11:09:00.000Z",
    }]);
    expect(groups.map(item => item.type)).toEqual(["single", "single"]);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      tracks: null, startPlace: null, endPlace: null, connectUrl: null,
    })));
    const setEventRef = vi.fn();
    const view = render(() => <>{groups.map(item => (
      <EventGroup group={item} highlightEventId={2} setEventRef={setEventRef} />
    ))}</>);
    expect(await view.findAllByRole("heading", { name: "Drive" })).toHaveLength(2);
    for (const id of [1, 2]) {
      const node = view.container.querySelector(`#event-${id}`);
      expect(node).toBeInTheDocument();
      expect(setEventRef).toHaveBeenCalledWith(id, node);
      expect(node?.firstElementChild?.classList.contains("ring-2")).toBe(id === 2);
    }
    expect(view.queryByRole("status")).toBeNull();
  });

  it.each([
    ["Riverside", null, "From Riverside", connectUrl + "?q=1"],
    [null, "Old Town", "To Old Town", connectUrl.replace("comma.ai", "comma.ai.example")],
    [null, "Old Town", "To Old Town", connectUrl.replace("Demo001", "")],
    [null, "Old Town", "To Old Town", connectUrl + "/extra"],
  ] as const)("uses partial place information and omits invalid links", async (startPlace, endPlace, label, url) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ startPlace, endPlace, connectUrl: url, tracks: null })));
    const view = render(() => <EventGroup group={group} />);
    await view.findByRole("heading", { name: label });
    expect(view.queryByRole("img")).toBeNull();
    expect(view.queryByRole("link")).toBeNull();
  });

  it("retains time and mileage when the private route is unavailable", async () => {
    const load = vi.fn().mockResolvedValue(Response.json({ error: "Unavailable" }, { status: 404 }));
    vi.stubGlobal("fetch", load);
    const view = render(() => <EventGroup group={group} />);
    expect(await view.findByRole("status")).toHaveTextContent("Route unavailable");
    expect(view.getByRole("heading", { name: "Drive" })).toBeInTheDocument();
    expect(view.getByText("12.4 mi · 24 min")).toBeInTheDocument();
    expect(view.queryByRole("img")).toBeNull();
    expect(view.queryByRole("link")).toBeNull();
  });
});
