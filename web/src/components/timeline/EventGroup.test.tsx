import { groupEvents } from "@shared/grouping";
import { fireEvent, render, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(getByText("AL")).toBeInTheDocument();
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

  it("keeps owner and unresolved phone identifiers off WhatsApp groups while counting reactions", () => {
    const jid = "120363000000000001@g.us";
    const owner = "+447700900000";
    const [group] = groupEvents([owner, "+447700900001"].map((number, id) => makeMessage({
      id, source: "whatsapp", source_account: owner, title: jid, conversation_id: jid,
      people: JSON.stringify([`phone:${number}`]), raw_data: JSON.stringify({ reactions: ["👍", "👍", ""] }),
    })), { dayTimeline: true });
    const { getByRole } = render(() => <EventGroup group={group} />);
    const card = getByRole("button", { name: /WhatsApp group, 2 messages, 4 reactions/ });
    expect(card.innerHTML).not.toMatch(/@g.us|\+4|👍/);
  });

  it("uses the same Timeline photo across linked accounts without loading an unlinked remote avatar", () => {
    const alice = { name: "Alice", contactId: 7, avatarUrl: "/api/contacts/7/photo", isSelf: false };
    populateCacheFromParticipants({
      "phone:alice": alice,
      "discord:alice": alice,
      "discord:bob": { name: "Bob", contactId: null, avatarUrl: "https://example.com/bob.jpg", isSelf: false },
    });
    const groups = groupEvents([
      makeMessage({ source: "whatsapp", type: "message:dm", people: '["phone:alice"]' }),
      makeMessage({ id: 2, people: '["discord:alice"]' }),
      makeMessage({ id: 3, people: '["discord:bob"]' }),
    ], { dayTimeline: true });
    const { container, getByText } = render(() => <>{groups.map(group => <EventGroup group={group} />)}</>);
    expect(Array.from(container.querySelectorAll("img"), img => img.getAttribute("src"))).toEqual([alice.avatarUrl, alice.avatarUrl]);
    expect(getByText("BO")).toBeInTheDocument();
    expect(container.innerHTML).not.toMatch(/example.com|are we still/);
  });

  it("shows the cached peer name on an outgoing WhatsApp DM", () => {
    const peer = "+447700900001";
    populateCacheFromParticipants({
      [`phone:${peer}`]: { name: "Alice", contactId: 1, avatarUrl: null, isSelf: false },
    });
    const [group] = groupEvents([makeMessage({
      source: "whatsapp", type: "message:dm", title: peer, conversation_id: peer,
      people: JSON.stringify(["phone:user", `phone:${peer}`]),
    })], { dayTimeline: true });
    const { getByRole } = render(() => <EventGroup group={group} />);
    expect(getByRole("button", { name: /Alice, 1 message/ })).not.toHaveTextContent(peer);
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
    expect(container.querySelector("time")).toHaveTextContent(fmt(groups[0].timeRange.start!));
    expect(container).toHaveTextContent(count === 1 ? "1 message" : "7 messages");
    expect(container).not.toHaveTextContent(" - ");
    fireEvent.click(getByRole("button"));
    expect(onOpenInWorkspace).toHaveBeenCalledWith(groups[0].events[0]);
  });

  it("updates faces from the contact cache, keeping three distinct speakers and skipping self and silent members", () => {
    const [group] = groupEvents(["owner", "a", "alias", "b", "c", "d"].map((sender, i) => makeMessage({
      id: i + 1, people: JSON.stringify([`discord:${sender}`, "discord:roster"]),
    })));
    const { getByText, container } = render(() => <EventGroup group={group} />);
    expect(getByText("OW")).toBeInTheDocument();
    const alice = { name: "Alice", contactId: 2, avatarUrl: "/avatars/alice.png", isSelf: false };
    populateCacheFromParticipants({
      "discord:owner": { name: "Owner", contactId: 1, avatarUrl: null, isSelf: true },
      "discord:a": alice,
      "discord:alias": alice,
      "discord:b": { name: "Bob", contactId: 3, avatarUrl: "https://example.com/remote.png", isSelf: false },
      "discord:c": { name: "Carol", contactId: null, avatarUrl: null, isSelf: false },
    });
    const images = container.querySelectorAll("img");
    expect(images).toHaveLength(1);
    expect(images[0]).toHaveAttribute("src", "/avatars/alice.png");
    expect(images[0].parentElement).toHaveTextContent(/^BOCA$/);
    fireEvent.error(images[0]);
    expect(getByText("AL").parentElement).toHaveTextContent(/^ALBOCA$/);
  });

  it.each([
    ["facebook", { conversation: { thread_type: "Regular" } }],
    ["google-chat", { dm_with_email: "alice@example.com" }],
  ] as const)("shows the other participant in outgoing %s DMs without showing a silent group roster", (source, raw) => {
    populateCacheFromParticipants({
      [source + ":owner"]: { name: "Owner", contactId: 1, avatarUrl: null, isSelf: true },
      [source + ":alice"]: { name: "Alice", contactId: 2, avatarUrl: "https://[", isSelf: false },
    });
    const message = makeMessage({
      source, type: "message", title: "Alice", raw_data: JSON.stringify(raw),
      people: JSON.stringify([source + ":owner", source + ":alice"]),
    });
    const groups = groupEvents([message, {
      ...message, id: 2, conversation_id: "other", title: "Book club", raw_data: "{}",
    }], { dayTimeline: true });
    const { getByRole } = render(() => <>{groups.map(group => <EventGroup group={group} />)}</>);
    expect(getByRole("button", { name: /Alice/ })).toHaveTextContent("AL");
    expect(getByRole("button", { name: /Book club/ })).not.toHaveTextContent("AL");
  });

  it("uses a DM peer for outgoing messages and never puts a LinkedIn subject or message excerpt on the card", () => {
    const [group] = groupEvents([makeMessage({
      source: "linkedin", type: "message", title: "Private message excerpt", content: "Private message excerpt",
      people: JSON.stringify(["linkedin:name:Owner", "linkedin:name:Alice Example"]),
    })]);
    populateCacheFromParticipants({
      "linkedin:name:Owner": { name: "Owner", contactId: 1, avatarUrl: null, isSelf: true },
    });
    const { getByRole } = render(() => <EventGroup group={group} />);
    const card = getByRole("button", { name: /Alice Example/ });
    expect(card.innerHTML).not.toMatch(/Private message|Owner/);
    expect(card).toHaveTextContent("AE");
  });

  it("counts forwarded photos once, voice messages and normalized reaction totals without exposing content", () => {
    const file = { id: "1", filename: "private.jpg", size: 123, url: "https://example.com/photo", content_type: "image/jpeg" };
    const [group] = groupEvents([
      makeMessage({ raw_data: JSON.stringify({
        attachments: [file, { ...file, id: "2", content_type: "audio/mpeg" }],
        message_snapshots: [{ message: { content: "Hidden quote", attachments: [file, { ...file, id: "3" }] } }],
        reactions: [{ emoji: { name: "private_emoji", id: "4" }, count: 3 }, { emoji: { name: "👍" }, count: 2 }],
      }) }),
      makeMessage({ id: 2, content: "Last secret", raw_data: JSON.stringify({ flags: 8192 }) }),
      makeMessage({ id: 3, raw_data: "malformed" }),
    ]);
    const { getByRole } = render(() => <EventGroup group={group} />);
    const card = getByRole("button");
    expect(card).toHaveAccessibleName(/Example Server #general, 3 messages, 2 photos, 1 voice note, 5 reactions/);
    fireEvent.mouseOver(card);
    expect(card.innerHTML).not.toMatch(/are we still|Last secret|private|example.com|Hidden quote|👍/);
    expect(card.querySelector("img, video, audio, a, [title]")).toBeNull();
  });

  it.each(["facebook", "instagram"])("counts each %s photo and voice note but skips videos and stickers", source => {
    const [group] = groupEvents([makeMessage({ source, raw_data: JSON.stringify({
      photos: [{ uri: "a.jpg" }, { uri: "b.png" }], videos: [{ uri: "movie.mp4" }], sticker: { uri: "fun.png" },
      audio_files: [{ uri: "voice.mp4" }], reactions: [{ actor: "Alice", reaction: "👍" }],
    }) })]);
    const { getByRole } = render(() => <EventGroup group={group} />);
    expect(getByRole("button")).toHaveAccessibleName(/1 message, 2 photos, 1 voice note, 1 reaction/);
  });

  it("keeps Google Messages accounts separate and avoids guessing voice notes from audio files", () => {
    const first = makeMessage({
      source: "google-messages", type: "rcs:sent", title: "Alice", people: JSON.stringify(["phone:sim", "phone:Alice"]),
      raw_data: JSON.stringify({
        media: [{ mime_type: "image/jpeg" }, { mime_type: "audio/mp4" }, { name: "unknown.png" }],
        reactions: [{ emoji: "👍", participant_ids: ["1", "2"] }],
      }),
    });
    const groups = groupEvents([first, { ...first, id: 2, source_account: "other", raw_data: "{}" }], { dayTimeline: true });
    const { getAllByRole } = render(() => <>{groups.map(group => <EventGroup group={group} />)}</>);
    const cards = getAllByRole("button");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAccessibleName(/1 message, 1 photo, 2 reactions$/);
    expect(cards[0]).not.toHaveTextContent("SI");
    expect(cards[1]).toHaveAccessibleName(/1 message$/);
  });

  it("keeps AI chat summaries and time ranges on their existing cards", () => {
    const [group] = groupEvents([
      makeMessage({ source: "chatgpt", type: "chatgpt:message:user" }),
      makeMessage({ id: 2, source: "chatgpt", type: "chatgpt:message:assistant", timestamp: "2026-07-10T10:25:00.000Z" }),
    ]);
    const { container } = render(() => <EventGroup group={group} />);
    expect(container).toHaveTextContent("2 messages (1 user, 1 assistant)");
    expect(container).toHaveTextContent(`${fmt(group.timeRange.start!)} - ${fmt(group.timeRange.end!)}`);
  });
});

describe("Google Health exercise cards", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const workout = makeMessage({
    source: "google-health", type: "exercise", source_id: "exercise:1", conversation_id: null,
    timestamp: "2026-01-30T12:14:00-08:00", end_timestamp: "2026-01-30T12:49:00-08:00",
    duration_ms: 2_100_000, people: null, content: null,
  });
  const walk = { ...workout, title: "Walk", raw_data: JSON.stringify({
    exercise: { exerciseType: "WALKING", exerciseMetadata: { hasGps: true } },
  }) };

  it("shows a detected walk with local times and active minutes excluding pauses", () => {
    const [group] = groupEvents([{ ...workout, title: "Walk", raw_data: JSON.stringify({
      dataSource: { recordingMethod: "PASSIVELY_MEASURED" },
      exercise: {
        exerciseType: "WALKING", activeDuration: "1800s",
        metricsSummary: { distanceMillimeters: 2840000, steps: "3746", averageHeartRateBeatsPerMinute: "106" },
      },
    }) }]);
    const load = vi.fn();
    vi.stubGlobal("fetch", load);
    const { container } = render(() => <EventGroup group={group} />);
    expect(load).not.toHaveBeenCalled();
    for (const text of ["12:14 – 12:49", "Google Health", "Walk", "2.84 km", "30 min walking", "3,746 steps", "106 bpm avg", "Auto-detected"]) {
      expect(container).toHaveTextContent(text);
    }
  });

  it("draws the local GPS outline automatically without fetching street tiles or joining gaps", async () => {
    const [group] = groupEvents([walk]);
    const load = vi.fn().mockResolvedValue(Response.json({
      tracks: [[[179.99, 0], [-179.99, 0]], [], [[-179.99, 0.01], [-179.98, 0.01]]],
    }));
    vi.stubGlobal("fetch", load);
    const view = render(() => <EventGroup group={group} />);
    const outline = await view.findByRole("img", { name: /GPS route/ });
    expect(outline.querySelector("path")?.getAttribute("d")).toMatch(/^M[^M]+M[^M]+$/);
    expect(view.queryByRole("button", { name: /Show route|Hide route/ })).toBeNull();
    expect(load).toHaveBeenCalledExactlyOnceWith("/api/events/1/workout-route", expect.objectContaining({ credentials: "include" }));
  });

  it("can retry a failed route request without reopening the workout", async () => {
    const [group] = groupEvents([walk]);
    const load = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ tracks: [[[1, 2], [3, 4]]] }));
    vi.stubGlobal("fetch", load);
    const view = render(() => <EventGroup group={group} />);
    fireEvent.click(await view.findByRole("button", { name: "Retry" }));
    expect(await view.findByRole("img", { name: /GPS route/ })).toBeInTheDocument();
    expect(view.queryByRole("status")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([
    [404, { error: "Workout not found" }],
    [200, { tracks: null }],
    [200, { tracks: [[], [[1, 2]]] }],
  ] as const)("keeps missing or unusable routes compact without prompting to retry (%i)", async (status, data) => {
    const [group] = groupEvents([walk]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(data, { status })));
    const view = render(() => <EventGroup group={group} />);
    expect(view.getByRole("status")).toHaveTextContent("Loading route");
    await waitFor(() => expect(view.queryByRole("status")).toBeNull());
    expect(view.getByText("Walk")).toBeInTheDocument();
    expect(view.queryByRole("button")).toBeNull();
    expect(view.queryByRole("img")).toBeNull();
  });

  it("cancels requests when switching workouts", async () => {
    const pending = Promise.withResolvers<Response>();
    const load = vi.fn().mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(Response.json({ tracks: [[[1, 2], [3, 4]]] }));
    vi.stubGlobal("fetch", load);
    const [id, setId] = createSignal(1);
    const view = render(() => <EventGroup group={groupEvents([{ ...walk, id: id() }])[0]} />);
    setId(2);
    expect(load.mock.calls[0][1].signal.aborted).toBe(true);
    pending.resolve(Response.json({ tracks: [[[5, 6], [7, 8]]] }));
    const outline = await view.findByRole("img", { name: /GPS route/ });
    expect(view.container.querySelector("#event-2")).toContainElement(outline);
    expect(view.queryByRole("status")).toBeNull();
    view.unmount();
    expect(load.mock.calls[1][1].signal.aborted).toBe(true);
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
