import { fireEvent, render, screen } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchRecordingTranscript } from "../../lib/api";
import { clearCache } from "../../lib/identities";
import type { TimelineEvent } from "../../lib/types";
import { ConversationMessage } from "./ConversationMessage";

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  fetchRecordingTranscript: vi.fn(),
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

  it("plays a call's recording under it, with its transcript", async () => {
    const turn = (index: number) => ({ speakerId: "a", speaker: "Speaker 1", start: index, time: "09:00", text: `Turn ${index + 1}` });
    vi.mocked(fetchRecordingTranscript).mockResolvedValue({
      unavailable: null,
      levellingUnavailable: null,
      engines: ["elevenlabs/scribe_v3"],
      estimate: { credits: 5, keyterms: [], quote: "quote" },
      possiblyCharged: false,
      parties: null,
      newVersion: null,
      previous: null,
      run: {
        id: 1, words: 16, olderInputs: null, preparation: "original", status: "done", engine: "elevenlabs/scribe_v2", requestedAt: "2026-07-14T10:00:00.000Z", finishedAt: "2026-07-14T10:01:00.000Z",
        creditsEstimate: 5, error: null, canRetry: false, turns: Array.from({ length: 8 }, (_, index) => turn(index)), speakers: [],
      },
    });
    const call = makeEvent({ source: "phone", type: "call:outgoing", content: "5m 0s", duration_ms: 300_000 });
    const recording = makeEvent({
      id: 7,
      source: "call-recordings",
      type: "recording:unknown",
      raw_data: JSON.stringify({ file: "phone_20260714-090005.amr", app: "phone", playable: true, unplayable_reason: null }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onMessageClick = vi.fn();
    const { container } = render(() => (
      <QueryClientProvider client={client}>
        <ConversationMessage
          event={call}
          conversationSource="phone"
          attachments={[]}
          recordings={[recording]}
          showSenderHeader
          density="full"
          highlighted={false}
          rangeMode
          onMessageClick={onMessageClick}
          onPersonClick={() => undefined}
          onReplyJump={() => false}
        />
      </QueryClientProvider>
    ));
    expect(container.querySelector("audio")?.getAttribute("src")).toBe("/api/call-recordings/7/audio");
    // Collapsed to its first turns, as on the recording card.
    expect(await screen.findByText("Turn 6")).toBeInTheDocument();
    expect(screen.queryByText("Turn 7")).toBeNull();
    // In export range mode the transcript's controls work and leave the selection alone.
    fireEvent.click(screen.getByRole("button", { name: "Show all 8 turns" }));
    expect(screen.getByText("Turn 8")).toBeInTheDocument();
    expect(onMessageClick).not.toHaveBeenCalled();
    // A click on the transcript's text still selects the call.
    fireEvent.click(screen.getByText("Turn 8"));
    expect(onMessageClick).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchRecordingTranscript).mock.calls[0]?.[0]).toBe(7);
  });
});
