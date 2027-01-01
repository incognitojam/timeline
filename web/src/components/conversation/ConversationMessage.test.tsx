import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { createStore } from "solid-js/store";
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchRecordingTranscript } from "../../lib/api";
import { clearCache, populateCacheFromParticipants } from "../../lib/identities";
import type { TimelineEvent } from "../../lib/types";
import { ConversationMessage } from "./ConversationMessage";

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  fetchRecordingTranscript: vi.fn(),
  fetchCallWaveform: vi.fn(async () => ({ durationMs: 300_000, peaks: [0.1, 0.5], markers: [] })),
}));

function makeEvent(overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    id: 42,
    source: "example",
    source_id: "message-42",
    source_account: "test",
    type: "message:dm",
    timestamp: "2026-07-14T09:00:00.000Z",
    end_timestamp: null,
    duration_ms: null,
    title: "Test conversation",
    content: "Hello",
    latitude: null,
    longitude: null,
    location_name: null,
    people: null,
    tags: null,
    raw_data: "{}",
    imported_at: "2026-07-14T09:00:00.000Z",
    import_batch: null,
    conversation_id: null,
    ...overrides,
  };
}

function renderMessage(event: TimelineEvent, density: "full" | "compact" = "full") {
  return render(() => (
    <ConversationMessage
      event={event}
      conversationSource={event.source}
      attachments={[]}
      showSenderHeader
      density={density}
      highlighted={false}
      onPersonClick={() => undefined}
      onReplyJump={() => false}
    />
  ));
}

describe("ConversationMessage", () => {
  beforeEach(() => {
    // Both surfaces resolve identifiers, so every test here reaches the identity
    // endpoint; the ones that care about the response stub their own.
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ resolved: {} }), { status: 200 }),
      ),
    );
  });

  afterEach(() => {
    clearCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps a mention mounted when the page returns the same participants", () => {
    const participants = { "discord:111": { name: "Alice", contactId: 1, isSelf: false, avatarUrl: null } };
    populateCacheFromParticipants(participants);
    const view = renderMessage(makeEvent({ source: "discord", content: "Ask <@111>" }));
    const mention = view.getByText("@Alice");
    populateCacheFromParticipants(participants);
    expect(view.getByText("@Alice")).toBe(mention);
  });

  it("keeps a GIF, revealed component and focused poll answer mounted across reactions", () => {
    const raw = {
      embeds: [{ type: "gifv", video: { url: "https://example.com/loop.mp4" } }],
      components: [{ type: 17, spoiler: true, components: [{ type: 10, content: "Surprise" }] }],
      poll: {
        question: { text: "Lunch?" }, allow_multiselect: false,
        answers: [{ answer_id: 1, poll_media: { text: "Yes" } }],
        voters: { answers: {} },
      },
    };
    const [event, setEvent] = createStore(makeEvent({ source: "discord", raw_data: JSON.stringify(raw) }));
    const view = renderMessage(event);
    const gif = view.container.querySelector("video");
    expect(gif).toBeInTheDocument();
    fireEvent.click(view.getByRole("button", { name: "Spoiler" }));
    fireEvent.click(view.getByRole("button", { name: "0 votes" }));
    const answer = screen.getByRole("button", { name: /Yes/ });
    answer.focus();
    setEvent("raw_data", JSON.stringify({ ...raw, reactions: [{ emoji: { name: "🎉" }, count: 2 }] }));
    expect(view.getByText("🎉")).toBeInTheDocument();
    expect(view.container.querySelector("video")).toBe(gif);
    expect(view.queryByText("Spoiler")).toBeNull();
    expect(answer).toHaveFocus();
    setEvent("raw_data", "{}");
    expect(view.container.querySelector("video")).toBeNull();
    expect(answer).not.toBeInTheDocument();
  });

  describe("Discord components", () => {
    const rawData = JSON.stringify({
      content: "",
      components: [{ type: 17, components: [{ type: 10, content: "Card text" }] }],
    });

    it("renders a Components V2 message whose stored content is still empty", () => {
      const { getAllByText } = renderMessage(
        makeEvent({ source: "discord", type: "message:guild", content: "", raw_data: rawData }),
      );

      expect(getAllByText("Card text")).toHaveLength(1);
    });

    it("does not repeat stored content that came from the components", () => {
      const { getAllByText } = renderMessage(
        makeEvent({ source: "discord", type: "message:guild", content: "Card text", raw_data: rawData }),
      );

      expect(getAllByText("Card text")).toHaveLength(1);
    });

    it("shows the edited badge when the card replaces the message text", () => {
      const { getByText } = renderMessage(
        makeEvent({ source: "discord", content: "Card text", raw_data: rawData, version_count: 1 }),
      );

      expect(getByText("(edited)")).toBeInTheDocument();
    });

    it("keeps real message text beside a legacy button row", () => {
      const { getByText } = renderMessage(
        makeEvent({
          source: "discord",
          content: "Real text",
          raw_data: JSON.stringify({
            components: [{ type: 1, components: [{ type: 2, style: 1, label: "Go" }] }],
          }),
        }),
      );

      expect(getByText("Real text")).toBeInTheDocument();
      expect(getByText("Go")).toBeInTheDocument();
    });

    it("ignores components on other sources", () => {
      const { queryByText } = renderMessage(makeEvent({ content: null, raw_data: rawData }));

      expect(queryByText("Card text")).toBeNull();
    });
  });

  it("resolves its reactors on hover and names them by the contact that comes back", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          resolved: {
            "discord:111": { name: "Alice", username: null, contactId: 1, avatarUrl: null },
          },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const view = renderMessage(makeEvent({
      source: "discord",
      raw_data: JSON.stringify({
        reactions: [{
          emoji: { id: null, name: "🎉" },
          count: 2,
          users: [
            { id: "111", name: "alice_2019" },
            { id: "222", name: "bob_2019" },
          ],
        }],
      }),
    }));

    const tooltip = view.getByTitle("alice_2019, bob_2019");
    // Nothing is resolved until a reader goes looking for the names.
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.mouseEnter(tooltip.parentElement as HTMLElement);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      identifiers: ["discord:111", "discord:222"],
    });

    // A reactor the server knows nothing about keeps the name captured with them.
    await vi.waitFor(() => {
      expect(view.getByTitle("Alice, bob_2019")).toBeInTheDocument();
    });
  });

  it("groups WhatsApp emoji without identifying reactors", () => {
    const view = renderMessage(makeEvent({
      source: "whatsapp",
      type: "message:group",
      raw_data: JSON.stringify({ reactions: ["👍🏽", "❤️", "👍🏽"] }),
    }));
    const chip = view.getByText("👍🏽").parentElement;
    expect(chip).toHaveTextContent("👍🏽2");
    expect(chip).not.toHaveAttribute("title");
    expect(view.getByText("❤️").parentElement).toHaveTextContent("❤️1");
  });

  it("shows Google Messages reactions with their reactors and counts", () => {
    const view = renderMessage(makeEvent({
      source: "google-messages",
      raw_data: JSON.stringify({
        participants: [
          { participant_id: "1", number: "+15550100000", is_me: true },
          { participant_id: "2", number: "+15550100001", name: "Alice", is_me: false },
        ],
        reactions: [{ emoji: "❤️", type: "RED_HEART", participant_ids: ["2", "1"] }],
      }),
    }));

    const chip = view.getByTitle("Alice, You");
    expect(chip).toHaveTextContent("❤️");
    expect(chip).toHaveTextContent("2");
  });

  it("draws an icon rather than an id for a Google Messages custom reaction", () => {
    const id = "5f0c9a52-7d3e-4b18-9c46-2e8a1b7d6f30";
    const view = renderMessage(makeEvent({
      source: "google-messages",
      raw_data: JSON.stringify({ reactions: [id] }),
    }));

    expect(view.getByRole("img", { name: "Custom reaction" })).toBeInTheDocument();
    expect(view.getByTitle("Custom reaction")).toBeInTheDocument();
    expect(view.queryByText(id)).toBeNull();
  });

  it("renders a Discord poll through the shared message surface", () => {
    const view = renderMessage(makeEvent({
      source: "discord",
      content: "Poll question",
      raw_data: JSON.stringify({
        poll: {
          question: { text: "Poll question" },
          answers: [{ answer_id: 1, poll_media: { text: "yes" } }],
          allow_multiselect: false,
        },
      }),
    }), "compact");

    expect(view.getByText("Poll question")).toBeInTheDocument();
    expect(view.getByText("yes")).toBeInTheDocument();
  });

  it("does not treat another source's raw poll key as a Discord poll", () => {
    const view = renderMessage(makeEvent({
      source: "facebook",
      raw_data: JSON.stringify({
        poll: {
          question: { text: "Poll question" },
          answers: [{ answer_id: 1, poll_media: { text: "yes" } }],
          allow_multiselect: false,
        },
      }),
    }));

    expect(view.queryByText("Poll question")).not.toBeInTheDocument();
  });

  it("shows call metadata in the compact surface", () => {
    const view = renderMessage(makeEvent({
      source: "facebook",
      type: "message:call",
      content: null,
      duration_ms: 61_000,
    }), "compact");

    expect(view.getByText("Call")).toBeInTheDocument();
    expect(view.getByText("(1m 1s)")).toBeInTheDocument();
  });

  it("keeps an Instagram media placeholder when the compact pane has no attachment row", () => {
    const view = renderMessage(
      makeEvent({
        source: "instagram",
        type: "message:dm:attachment",
        content: "[photo]",
      }),
      "compact",
    );

    expect(view.getByText("[photo]")).toBeInTheDocument();
  });

  it("marks a message with captured versions as edited", () => {
    const view = renderMessage(makeEvent({ version_count: 1 }));

    expect(view.getByText("(edited)")).toHaveAttribute(
      "title",
      "Edited · 1 earlier version captured",
    );
  });

  it("marks a source-deleted compact message while keeping its archived content", () => {
    const view = renderMessage(
      makeEvent({ source_deleted_observed_at: "2026-08-08T10:00:00.000Z" }),
      "compact",
    );

    expect(view.getByText("Hello")).toBeInTheDocument();
    expect(view.getByText("deleted")).toHaveClass("text-xs");
    expect(view.container.querySelector("#event-42 .flex-1")).toHaveClass(
      "border-l-2",
      "opacity-70",
    );
  });

  it("opens each recording without selecting the call or fetching transcripts", async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ resolved: {
      "contact:9:recording": { name: "Bob", contactId: 9, isSelf: false },
    } }));
    const call = makeEvent({ source: "phone", type: "call:outgoing", content: "5m 0s", duration_ms: 300_000 });
    const recording = makeEvent({
      id: 7,
      source: "call-recordings",
      type: "recording:unknown",
      raw_data: JSON.stringify({ file: "phone_20260714-090005.amr", app: "phone", playable: true, unplayable_reason: null }),
    });
    const corrected = { ...recording, id: 8, people: '["contact:9:recording"]' };
    const onMessageClick = vi.fn();
    const history = createMemoryHistory();
    const { container } = render(() => (
      <MemoryRouter history={history}>
        <Route path="/" component={() => (
          <ConversationMessage
            event={call}
            conversationSource="phone"
            attachments={[]}
            recordings={[recording, corrected]}
            showSenderHeader
            density="full"
            highlighted={false}
            rangeMode
            onMessageClick={onMessageClick}
            onPersonClick={() => undefined}
            onReplyJump={() => false}
          />
        )} />
        <Route path="/recordings" component={() => <p>Recordings</p>} />
      </MemoryRouter>
    ));
    expect([...container.querySelectorAll("audio")].map(audio => audio.getAttribute("src"))).toEqual([
      "/api/call-recordings/7/audio", "/api/call-recordings/8/audio",
    ]);
    expect(await screen.findByRole("link", { name: "Bob" })).toHaveAttribute("href", "/contacts?id=9");
    const links = screen.getAllByRole("link", { name: "Open recording →" });
    expect(links.map(link => link.getAttribute("href"))).toEqual(["/recordings?id=7", "/recordings?id=8"]);
    expect(fetchRecordingTranscript).not.toHaveBeenCalled();
    expect(screen.queryByText(/Change|Link to contact|Unlink/)).toBeNull();
    expect(screen.queryByText("Test conversation")).toBeNull();
    fireEvent.click(screen.getByText("5m 0s"));
    expect(onMessageClick).toHaveBeenCalledOnce();
    onMessageClick.mockClear();
    fireEvent.click((await screen.findAllByRole("slider", { name: "Seek recording" }))[0]);
    fireEvent.click(links[1]);
    await screen.findByText("Recordings");
    expect(history.get()).toBe("/recordings?id=8");
    expect(onMessageClick).not.toHaveBeenCalled();
  });
});
