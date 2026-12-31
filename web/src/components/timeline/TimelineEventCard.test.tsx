import TransactionCard from "./TransactionCard";
import { fireEvent, render } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineEvent } from "../../lib/types";
import { clearCache, populateCache } from "../../lib/identities";
import TimelineEventCard from "./TimelineEventCard";

vi.mock("@solidjs/router", () => ({
  useNavigate: () => vi.fn(),
}));

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

// Minimal YouTube event as produced by the google-youtube parser:
// title = video title, content = channel name, people = [channel identity].
function makeYouTubeEvent(overrides: Partial<TimelineEvent>): TimelineEvent {
  return {
    id: 1,
    source: "youtube",
    source_id: "like-https://example.com/watch?v=abc-2026-07-10T10:20:00.000Z",
    source_account: "user",
    type: "youtube:like",
    timestamp: "2026-07-10T10:20:00.000Z",
    end_timestamp: null,
    duration_ms: null,
    title: "An Example Science Video",
    content: "Example Channel",
    latitude: null,
    longitude: null,
    location_name: null,
    people: JSON.stringify(["youtube:UCchannel1"]),
    tags: JSON.stringify(["like", "video", "has-channel"]),
    raw_data: "{}",
    imported_at: "2026-07-10T10:20:00.000Z",
    import_batch: null,
    conversation_id: null,
    ...overrides,
  };
}

function seedChannelIdentity(name: string) {
  populateCache({
    "youtube:UCchannel1": { name, username: null, contactId: null, avatarUrl: null, isSelf: false },
  });
}

// jsdom has no layout, so clamping is simulated: an observed paragraph reports
// an overflowing scrollHeight only while the clamp class is applied.
function stubClamping(overflows: boolean) {
  class TestResizeObserver implements ResizeObserver {
    #callback: ResizeObserverCallback;

    constructor(callback: ResizeObserverCallback) {
      this.#callback = callback;
    }

    observe(target: Element) {
      const clamped = () => target.classList.contains("line-clamp-2");
      Object.defineProperty(target, "clientHeight", { configurable: true, get: () => 40 });
      Object.defineProperty(target, "scrollHeight", {
        configurable: true,
        get: () => (overflows && clamped() ? 120 : 40),
      });
      // Real observations are delivered after layout, so the clamp class is
      // already applied by the time the callback measures.
      queueMicrotask(() => this.#callback([], this));
    }

    unobserve() {}
    disconnect() {}
  }

  vi.stubGlobal("ResizeObserver", TestResizeObserver);
}

describe("transaction cards", () => {
  const transaction = (time: string | null) => makeYouTubeEvent({
    source: "bank", source_account: null, type: "transaction", title: "-£3.20 - Coffee", content: "-£3.20 - Coffee", people: null, tags: null,
    timestamp: "2026-01-15T00:00:00Z", raw_data: JSON.stringify({ row: {}, transaction: { time } }),
  });

  const monzo = makeYouTubeEvent({
    source: "monzo", source_account: "uk_retail", type: "transaction", title: null, content: null,
    raw_data: JSON.stringify({ amount: 0, currency: "GBP", description: "Card check" }),
    people: JSON.stringify(["monzo:user_123"]),
  });

  afterEach(clearCache);

  it("shows a zero amount without a sign or an unresolved identifier", () => {
    const view = render(() => <TransactionCard event={monzo} onPersonClick={vi.fn()} />);
    expect(view.getByText("£0.00")).toBeVisible();
    expect(view.container.textContent).not.toContain("user_123");
    expect(view.queryByRole("button")).toBeNull();
  });

  it("opens a linked person even when there are no other details", () => {
    populateCache({ "monzo:user_123": { name: "Alice", username: null, contactId: 7, avatarUrl: null, isSelf: false } });
    const click = vi.fn();
    const view = render(() => <TransactionCard event={monzo} onPersonClick={click} />);
    const opener = view.getByRole("button", { name: /Card check/ });
    expect(view.queryByText("AL")).toBeNull();
    fireEvent.click(opener);
    const person = view.getByRole("button", { name: "Alice" });
    expect(opener).not.toContainElement(person);
    fireEvent.click(person);
    expect(click).toHaveBeenCalledWith("monzo:user_123", "monzo", expect.any(MouseEvent));
  });

  it("shows the contact's name and stored photo, but never loads one from another website", () => {
    const event = { ...monzo, raw_data: JSON.stringify({ amount: 3955, currency: "GBP", counterparty: { name: "Alice Jane Example" } }) };
    const contact = { name: "Alice", username: null, contactId: 7, isSelf: false };
    const card = (avatarUrl: string) => {
      populateCache({ "monzo:user_123": { ...contact, avatarUrl } });
      return render(() => <TransactionCard event={event} onPersonClick={vi.fn()} />);
    };
    const stored = card("/api/contacts/7/photo");
    expect(stored.getByRole("button", { name: /From Alice\s*\+£39.55/ })).toBeVisible();
    expect(stored.container.querySelector("img")).toHaveAttribute("src", "/api/contacts/7/photo");
    stored.unmount();
    const elsewhere = card("https://photos.example.com/alice.png");
    expect(elsewhere.container.querySelector("img")).toBeNull();
    expect(elsewhere.getByText("AL")).toBeInTheDocument();
    elsewhere.unmount();
    populateCache({ "monzo:user_123": { ...contact, contactId: null, avatarUrl: null } });
    const unlinked = render(() => <TransactionCard event={event} onPersonClick={vi.fn()} />);
    expect(unlinked.getByRole("button", { name: /From Alice Jane Example\s*\+£39.55/ })).toBeVisible();
    expect(unlinked.queryByText("AL")).toBeNull();
  });

  it("omits a link to the owner", () => {
    populateCache({ "monzo:user_123": { name: "Owner", username: null, contactId: 1, avatarUrl: null, isSelf: true } });
    const view = render(() => <TransactionCard event={monzo} onPersonClick={vi.fn()} />);
    expect(view.queryByRole("button")).toBeNull();
  });

  it("offers details only when the statement has more to say", () => {
    const event = { ...transaction(null), location_name: "Mill Street" };
    const view = render(() => <TransactionCard event={event} />);
    const button = view.getByRole("button", { name: /Coffee/ });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(view.getByText("Mill Street")).toBeVisible();
    fireEvent.click(button);
    expect(view.queryByText("Mill Street")).toBeNull();
  });

  it.each(["en-US", "en-GB"])("uses the viewer's %s clock for timed rows", locale => {
    const date = new Date(2026, 0, 15, 17, 45);
    const format = Date.prototype.toLocaleTimeString;
    const clock = vi.spyOn(Date.prototype, "toLocaleTimeString").mockImplementation(function (this: Date, _, options) {
      return format.call(this, locale, options);
    });
    try {
      const event = { ...transaction("17:45:00"), timestamp: date };
      const view = render(() => <TransactionCard event={event} />);
      expect(view.container.textContent).toContain(locale === "en-GB" ? "17:45" : "05:45");
    } finally {
      clock.mockRestore();
    }
  });

  it("shows no time for a date alone, and keeps a genuine midnight", () => {
    const alone = render(() => <TransactionCard event={transaction(null)} />);
    expect(alone.getByText("Coffee")).toBeInTheDocument();
    expect(alone.getByText("−£3.20")).toBeInTheDocument();
    expect(alone.queryByRole("button")).toBeNull();
    expect(alone.container.textContent).not.toMatch(/\d\d:\d\d/);
    const timed = render(() => <TransactionCard event={transaction("00:00:00")} />);
    expect(timed.container.textContent).toMatch(/\d\d:\d\d/);
  });
});

describe("Jellyfin episode titles", () => {
  const episode = { Name: "Low Tide", SeriesName: "Lantern Row", ParentIndexNumber: 2, IndexNumber: 3 };

  it.each([
    { Name: episode.Name },
    { ...episode, SeriesName: " " },
    { ...episode, IndexNumber: null },
    { ...episode, Name: 123 },
    { ...episode, SeriesName: 123 },
    { ...episode, IndexNumber: { value: 3 } },
  ])("keeps the full recorded title for incomplete or malformed metadata %j", item => {
    const title = "Lantern Row - s02e03 - Low Tide";
    const event = makeYouTubeEvent({
      source: "jellyfin", type: "jellyfin:episode", title, content: null, people: null, tags: null,
      duration_ms: 600000, raw_data: JSON.stringify({ item }),
    });
    const { getByText, container } = render(() => <TimelineEventCard event={event} />);
    expect(getByText(title)).toBeInTheDocument();
    expect(getByText("10m")).toBeInTheDocument();
    expect(container.textContent).not.toContain("[object Object]");
  });
});

describe("TimelineEventCard content expansion", () => {
  afterEach(() => {
    clearCache();
    vi.unstubAllGlobals();
  });

  const listen = () =>
    makeYouTubeEvent({
      source: "spotify",
      type: "listen:track",
      title: "A Song",
      content: "A Song by An Artist from An Album That Has A Rather Long Name Indeed",
      people: null,
    });

  it("offers no toggle when the content fits inside the clamp", async () => {
    stubClamping(false);
    const { queryByText } = render(() => <TimelineEventCard event={listen()} />);
    await new Promise((resolve) => queueMicrotask(() => resolve(null)));

    expect(queryByText("Show more")).not.toBeInTheDocument();
  });

  it("toggles the clamp when the content is cut off", async () => {
    stubClamping(true);
    const { findByText, getByText, queryByText } = render(() => <TimelineEventCard event={listen()} />);

    const content = getByText("A Song by An Artist from An Album That Has A Rather Long Name Indeed");
    expect(content).toHaveClass("line-clamp-2");

    (await findByText("Show more")).click();
    expect(content).not.toHaveClass("line-clamp-2");

    getByText("Show less").click();
    expect(content).toHaveClass("line-clamp-2");
    expect(queryByText("Show more")).toBeInTheDocument();
  });
});

describe("TimelineEventCard youtube events", () => {
  afterEach(() => {
    clearCache();
  });

  it("shows the channel once, without angle brackets", () => {
    seedChannelIdentity("Example Channel");
    const { container, getByText } = render(() => (
      <TimelineEventCard event={makeYouTubeEvent({})} />
    ));

    expect(getByText("An Example Science Video")).toBeInTheDocument();
    const text = container.textContent ?? "";
    expect(countOccurrences(text, "Example Channel")).toBe(1);
    expect(text).not.toContain("<Example Channel>");
  });

  it("hides the sender line when it duplicates the title (subscribe events)", () => {
    seedChannelIdentity("Example Channel");
    const { container } = render(() => (
      <TimelineEventCard
        event={makeYouTubeEvent({
          type: "youtube:subscribe",
          title: "Example Channel",
          content: "Example Channel",
        })}
      />
    ));

    expect(countOccurrences(container.textContent ?? "", "Example Channel")).toBe(1);
  });

  it("keeps angle-bracket senders for message sources", () => {
    populateCache({
      "discord:123": { name: "Alice", username: null, contactId: null, avatarUrl: null, isSelf: false },
    });
    const { getByText } = render(() => (
      <TimelineEventCard
        event={makeYouTubeEvent({
          source: "discord",
          type: "message:dm",
          title: "alice",
          content: "hello there",
          people: JSON.stringify(["discord:123"]),
        })}
      />
    ));

    expect(getByText("<Alice>")).toBeInTheDocument();
    expect(getByText("hello there")).toBeInTheDocument();
  });
});

describe("TimelineEventCard self sender", () => {
  afterEach(() => {
    clearCache();
  });

  function seedSelf() {
    populateCache({
      "spotify:owner": { name: "Owner Example", username: null, contactId: 1, avatarUrl: null, isSelf: true },
    });
  }

  it("omits the sender line on the user's own activity", () => {
    seedSelf();
    const { container } = render(() => (
      <TimelineEventCard
        event={makeYouTubeEvent({
          source: "spotify",
          type: "listen:track",
          title: "A Song",
          content: "A Song by An Artist from An Album",
          people: JSON.stringify(["spotify:owner"]),
        })}
      />
    ));

    const text = container.textContent ?? "";
    expect(text).not.toContain("Owner Example");
    expect(text).toContain("A Song by An Artist from An Album");
  });

  it("names the user as \"You\" on their own messages", () => {
    populateCache({
      "discord:self": { name: "Owner Example", username: null, contactId: 1, avatarUrl: null, isSelf: true },
    });
    const { getByText, container } = render(() => (
      <TimelineEventCard
        event={makeYouTubeEvent({
          source: "discord",
          type: "message:dm",
          title: "alice",
          content: "see you tomorrow",
          people: JSON.stringify(["discord:self"]),
        })}
      />
    ));

    expect(getByText("<You>")).toBeInTheDocument();
    expect(container.textContent ?? "").not.toContain("Owner Example");
  });
});
