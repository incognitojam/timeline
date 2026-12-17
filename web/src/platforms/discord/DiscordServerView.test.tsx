import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscordServerDetail, DiscordServerLeaderboard, DiscordServerParticipant } from "../../lib/api";
import DiscordServerView from "./DiscordServerView";

vi.mock("../../lib/echarts-theme", () => ({
  useChartTheme: () => ({ option: (option: unknown) => option, palette: () => ["#5865f2"] }),
}));

vi.mock("../../ui/echarts", () => ({
  EChartsAutoSize: () => <div data-testid="activity-chart" />,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function serverDetail(overrides: Partial<DiscordServerDetail> = {}): DiscordServerDetail {
  return {
    guildId: "guild-1",
    name: "Example server",
    iconUrl: null,
    channelCount: 0,
    messageCount: 0,
    firstMessage: null,
    lastMessage: null,
    categories: [],
    activityByMonth: [],
    emojiCount: 0,
    emojiUploaders: [],
    ...overrides,
  };
}

function participant(name: string, messages: number, words: number): DiscordServerParticipant {
  return { identifier: `discord:${name}`, name, contactId: null, avatarUrl: null, messages, words };
}

/** Serves the detail payload, and a leaderboard per `?period=`. */
function stubServerApi(
  detail: DiscordServerDetail,
  leaderboards: Record<string, DiscordServerParticipant[]> = {},
) {
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/leaderboard")) {
      const period = url.searchParams.get("period") ?? "all";
      const body: DiscordServerLeaderboard = {
        period: period as DiscordServerLeaderboard["period"],
        participants: leaderboards[period] ?? [],
      };
      return Promise.resolve(Response.json(body));
    }
    return Promise.resolve(Response.json(detail));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderServer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const history = createMemoryHistory();
  history.set({ value: "/server/discord/guild-1", replace: true });

  return render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}>
        <Route path="/server/:source/:id" component={DiscordServerView} />
      </MemoryRouter>
    </QueryClientProvider>
  ));
}

/** Participant names in the order the leaderboard renders them. */
function rankedNames(container: HTMLElement, names: string[]): string[] {
  const text = container.textContent ?? "";
  return names
    .filter((name) => text.includes(name))
    .sort((a, b) => text.indexOf(a) - text.indexOf(b));
}

describe("DiscordServerView", () => {
  it("identifies threads in channel link names", async () => {
    stubServerApi(serverDetail({
      channelCount: 2,
      messageCount: 2,
      categories: [
        {
          name: "General",
          messageCount: 2,
          channels: [
            {
              conversationId: "channel-1",
              name: "announcements",
              title: "announcements",
              lastEventId: 1,
              isThread: false,
              messageCount: 1,
              lastMessage: null,
            },
            {
              conversationId: "thread-1",
              name: "release discussion",
              title: "release discussion",
              lastEventId: 2,
              isThread: true,
              messageCount: 1,
              lastMessage: null,
            },
          ],
        },
      ],
    }));

    const view = renderServer();

    expect(
      await view.findByRole("link", { name: /Thread\s*release discussion/ }),
    ).toBeInTheDocument();
    expect(view.getByRole("link", { name: /^announcements/ })).toBeInTheDocument();
  });

  it("ranks participants by messages or words for a chosen period", async () => {
    const fetchMock = stubServerApi(
      serverDetail({
        activityByMonth: [
          { month: "2024-11", count: 3 },
          { month: "2024-12", count: 0 },
          { month: "2025-01", count: 5 },
        ],
      }),
      {
        all: [participant("Alice", 10, 20), participant("Bob", 5, 80)],
        "2024": [participant("Carol", 3, 12)],
      },
    );

    const view = renderServer();
    expect(await view.findByText("Alice")).toBeInTheDocument();

    // All time, the trailing 12 months, then each active year, newest first.
    const periodSelect = view.getByRole("combobox", { name: "Time range" }) as HTMLSelectElement;
    expect([...periodSelect.options].map((o) => o.textContent)).toEqual([
      "All time",
      "Last 12 months",
      "2025",
      "2024",
    ]);

    expect(rankedNames(view.container, ["Alice", "Bob"])).toEqual(["Alice", "Bob"]);
    expect(view.getByText("15")).toBeInTheDocument(); // total messages
    expect(view.getByText("100")).toBeInTheDocument(); // total words

    fireEvent.click(view.getByText("Words"));
    expect(rankedNames(view.container, ["Alice", "Bob"])).toEqual(["Bob", "Alice"]);
    expect(view.getByText("80")).toBeInTheDocument();

    fireEvent.change(periodSelect, { target: { value: "2024" } });
    expect(await view.findByText("Carol")).toBeInTheDocument();
    await waitFor(() => expect(view.queryByText("Alice")).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/leaderboard?period=2024"))).toBe(true);
  });

  it("shows the top 15 until every participant is asked for", async () => {
    const names = Array.from({ length: 16 }, (_, i) => `Person ${String(i + 1).padStart(2, "0")}`);
    stubServerApi(serverDetail(), { all: names.map((name, i) => participant(name, 100 - i, 1)) });

    const view = renderServer();
    expect(await view.findByText("Person 15")).toBeInTheDocument();
    expect(view.queryByText("Person 16")).not.toBeInTheDocument();

    fireEvent.click(view.getByRole("button", { name: "Show all 16" }));
    expect(view.getByText("Person 16")).toBeInTheDocument();

    fireEvent.click(view.getByRole("button", { name: "Show fewer" }));
    expect(view.queryByText("Person 16")).not.toBeInTheDocument();
  });

  it("says when a period has no messages", async () => {
    stubServerApi(serverDetail({ activityByMonth: [{ month: "2025-01", count: 5 }] }), {
      all: [participant("Alice", 10, 20)],
    });

    const view = renderServer();
    expect(await view.findByText("Alice")).toBeInTheDocument();

    fireEvent.change(view.getByRole("combobox", { name: "Time range" }), { target: { value: "12m" } });
    expect(await view.findByText("No messages in the last 12 months.")).toBeInTheDocument();
  });
});
