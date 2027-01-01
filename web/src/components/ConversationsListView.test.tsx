import { createMemoryHistory, MemoryRouter, Route, useLocation } from "@solidjs/router";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingAgentConversationListItem, ConversationListItem } from "../lib/api";
import { cachedConversationRow, queryKeys } from "../lib/queries";
import * as transitions from "../lib/view-transition";
import { CONVERSATIONS_PAGE_SIZE } from "../lib/query-params";
import ConversationsListView, { AiChatsListView, CodingConversationsListView } from "./ConversationsListView";

const apiMocks = vi.hoisted(() => ({
  fetchAuthStatus: vi.fn(),
  fetchConversations: vi.fn(),
  fetchConversationSources: vi.fn(),
  fetchCodingAgentConversations: vi.fn(),
  fetchCodingAgentConversationFilters: vi.fn(),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    ...apiMocks,
    fetchCodingProjectIcons: async () => ({ icons: {} }),
  };
});

const conversation: ConversationListItem = {
  source: "discord",
  sourceAccount: null,
  conversationId: "conversation-1",
  title: "Alice and Bob",
  messageCount: 42,
  firstMessage: "2026-07-01T10:00:00.000Z",
  lastMessage: "2026-07-02T10:00:00.000Z",
};

function createTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false },
    },
  });
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderRoutes(client: QueryClient, path = "/conversations") {
  const history = createMemoryHistory();
  history.set({ value: path, replace: true });

  return render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}>
        <Route path="/conversations" component={ConversationsListView} />
        <Route path="/coding/conversations" component={() => (<><CodingConversationsListView /><LocationProbe /></>)} />
        <Route path="/ai-chats" component={() => (<><AiChatsListView /><LocationProbe /></>)} />
      </MemoryRouter>
    </QueryClientProvider>
  ));
}

const codingConversation: CodingAgentConversationListItem = {
  source: "codex",
  sourceAccount: "local",
  conversationId: "codex-1",
  title: "Fix the build",
  messageCount: 12,
  firstMessage: "2026-07-01T10:00:00.000Z",
  lastMessage: "2026-07-02T10:00:00.000Z",
  project: "example-app",
};

class ChangeStream extends EventTarget {
  static connections: ChangeStream[] = [];
  close = vi.fn();
  onopen?: () => void;
  onmessage?: () => void;
  onerror?: () => void;

  constructor(url: string) {
    super();
    expect(url).toBe("/api/changes");
    ChangeStream.connections.push(this);
  }
}

describe("ConversationsListView", () => {
  beforeEach(() => {
    ChangeStream.connections = [];
    vi.stubGlobal("EventSource", ChangeStream);
    apiMocks.fetchAuthStatus.mockResolvedValue({ authEnabled: true, authenticated: true });
    apiMocks.fetchConversationSources.mockResolvedValue({ sources: ["discord", "whatsapp"] });
    apiMocks.fetchConversations.mockResolvedValue({ conversations: [conversation], total: 1 });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("moves the same links across sources and accounts and keeps the visible header available", async () => {
    const client = createTestClient();
    const other = { ...conversation, source: "whatsapp", title: "Other source" };
    const account = { ...conversation, sourceAccount: "second", title: "Other account" };
    const inactive = queryKeys.codingAgentConversations({ offset: 50 });
    client.setQueryData(inactive, { conversations: [codingConversation], total: 51 });
    client.setQueryData(queryKeys.conversations({ scope: "messages", search: "old" }),
      { conversations: [{ ...account, title: "Old name" }], total: 1 }, { updatedAt: Date.now() - 1000 });
    client.setQueryData(queryKeys.conversations({ scope: "messages", offset: 0, limit: CONVERSATIONS_PAGE_SIZE }), {
      conversations: [conversation, other, account], total: 3,
    });
    const view = renderRoutes(client, "/conversations");
    const link = (title: string) => view.getByText(title).closest("a");
    await view.findByText(account.title);
    const links = [conversation, other, account].map(row => link(row.title));
    links[2]?.focus();
    const next = Promise.withResolvers<unknown>();
    apiMocks.fetchConversations.mockReturnValueOnce(next.promise);
    ChangeStream.connections[0].onmessage?.();
    await vi.waitFor(() => expect(client.getQueryCache().find({ queryKey: inactive })?.isStaleByTime(30_000)).toBe(true));
    expect(cachedConversationRow(client, account.source, account.conversationId, "second")).toEqual(account);
    expect(view.container.querySelector('[aria-busy="true"], [role="status"]')).toBeNull();
    next.resolve({ conversations: [{ ...account, messageCount: 43 }, conversation, other], total: 3 });
    await view.findByText("43");
    expect(link(account.title)).toBe(links[2]);
    expect(links[2]?.previousElementSibling).toBeNull();
    expect(links[2]).toHaveFocus();
    expect(link(conversation.title)).toBe(links[0]);
    expect(link(other.title)).toBe(links[1]);
  });

  it("catches up on first open even when the previous visit is still fresh", async () => {
    const client = createTestClient();
    client.setQueryData(queryKeys.conversations({ scope: "assistants", offset: 0, limit: CONVERSATIONS_PAGE_SIZE }), {
      conversations: [conversation], total: 1,
    });
    const view = renderRoutes(client, "/ai-chats");
    await view.findByText(conversation.title);
    expect(apiMocks.fetchConversations).not.toHaveBeenCalled();
    apiMocks.fetchConversations.mockResolvedValueOnce({ conversations: [], total: 0 });
    ChangeStream.connections[0].onopen?.();
    await view.findByText("No conversations found.");
  });

  it("finishes slow initial and background requests during steady changes, then catches up once", async () => {
    vi.useFakeTimers();
    const initial = Promise.withResolvers<unknown>();
    const slow = Promise.withResolvers<unknown>();
    const page = { conversations: [codingConversation], total: 1 };
    const fetch = apiMocks.fetchCodingAgentConversations.mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(slow.promise).mockResolvedValue(page);
    apiMocks.fetchCodingAgentConversationFilters.mockResolvedValue({ sources: [], projects: [], unassigned: 0 });
    const view = renderRoutes(createTestClient(), "/coding/conversations");
    const [stream] = ChangeStream.connections;
    stream.onopen?.();
    for (const [index, response] of [initial, slow].entries()) {
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        stream.onmessage?.();
      }
      expect(fetch).toHaveBeenCalledTimes(index + 1);
      expect(fetch.mock.calls[index][0].signal.aborted).toBe(false);
      response.resolve(page);
      await vi.advanceTimersByTimeAsync(0);
      expect(view.getByText(codingConversation.title)).toBeInTheDocument();
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    stream.onmessage?.();
    stream.onmessage?.();
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("reloads the old filter after leaving mid-refresh without reviving invalidated headers", async () => {
    const client = createTestClient();
    const hidden = queryKeys.conversations({ scope: "messages", search: "hidden" });
    client.setQueryData(hidden, { conversations: [{ ...conversation, conversationId: "hidden" }], total: 1 });
    await client.invalidateQueries({ queryKey: hidden });
    const view = renderRoutes(client);
    await view.findByText(conversation.title);
    apiMocks.fetchConversations.mockReturnValueOnce(new Promise(() => {}));
    ChangeStream.connections[0].onmessage?.();
    await vi.waitFor(() => expect(apiMocks.fetchConversations).toHaveBeenCalledTimes(2));
    expect(cachedConversationRow(client, "discord", "hidden")).toBeUndefined();
    const select = view.getByRole("combobox");
    apiMocks.fetchConversations.mockResolvedValueOnce({ conversations: [], total: 0 });
    fireEvent.change(select, { target: { value: "discord" } });
    await view.findByText("No conversations found.");
    fireEvent.change(select, { target: { value: "" } });
    await view.findByText(conversation.title);
    expect(apiMocks.fetchConversations).toHaveBeenCalledTimes(4);
  });

  it("keeps good rows after a failed refresh and tries again without a new change", async () => {
    const view = renderRoutes(createTestClient());
    await view.findByText(conversation.title);
    vi.useFakeTimers();
    apiMocks.fetchConversations.mockRejectedValueOnce(new Error("Reload failed"))
      .mockResolvedValueOnce({ conversations: [], total: 0 });
    ChangeStream.connections[0].onmessage?.();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(9999);
      ChangeStream.connections[0].dispatchEvent(new Event("heartbeat"));
    }
    expect(view.getByText(conversation.title)).toBeInTheDocument();
    expect(view.container.querySelector('[aria-busy="true"], [role="status"]')).toBeNull();
    expect(apiMocks.fetchConversations).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3);
    expect(view.getByText("No conversations found.")).toBeInTheDocument();
    apiMocks.fetchConversations.mockRejectedValueOnce(new Error("Reload failed"));
    ChangeStream.connections[0].onmessage?.();
    await vi.advanceTimersByTimeAsync(2000);
    ChangeStream.connections[0].onmessage?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(view.getByText(conversation.title)).toBeInTheDocument();
  });

  it("requests sign-in instead of reconnecting when the session expires", async () => {
    // Layout replaces the page with the login form.
    const required = vi.fn(() => view.unmount());
    window.addEventListener("auth:required", required, { once: true });
    apiMocks.fetchAuthStatus.mockResolvedValueOnce({ authEnabled: true, authenticated: false });
    vi.useFakeTimers();
    const view = renderRoutes(createTestClient());
    ChangeStream.connections[0].onerror?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(required).toHaveBeenCalledOnce();
    expect(ChangeStream.connections).toHaveLength(1);
  });

  it("stops waiting to reveal a returning conversation once the owner scrolls", async () => {
    const view = renderRoutes(createTestClient());
    const row = (await view.findByText(conversation.title)).closest("a")!;
    const reveal = vi.spyOn(transitions, "revealSharedElement");
    vi.spyOn(transitions, "sharedElementName").mockReturnValue("returning");
    fireEvent.scroll(row.parentElement!);
    apiMocks.fetchConversations.mockResolvedValueOnce({
      conversations: [{ ...conversation, conversationId: "returning", title: "Returning" }, conversation], total: 2,
    });
    ChangeStream.connections[0].onmessage?.();
    await view.findByText("Returning");
    await new Promise(requestAnimationFrame);
    expect(reveal).not.toHaveBeenCalled();
  });

  it("updates relative dates on retained rows", async () => {
    const client = createTestClient();
    vi.setSystemTime(new Date("2026-07-02T12:00:00Z"));
    client.setQueryData(queryKeys.conversations({ scope: "messages", offset: 0, limit: CONVERSATIONS_PAGE_SIZE }), {
      conversations: [conversation], total: 1,
    });
    const view = renderRoutes(client);
    const date = await view.findByText("today");
    vi.setSystemTime(new Date("2026-07-03T12:00:00Z"));
    ChangeStream.connections[0].onmessage?.();
    expect(await view.findByText("yesterday")).toBe(date);
  });

  it("recovers from a hung list request and a hung sign-in check", async () => {
    vi.useFakeTimers();
    apiMocks.fetchConversations.mockReturnValueOnce(new Promise(() => {}));
    renderRoutes(createTestClient());
    const streams = ChangeStream.connections;
    const signal = apiMocks.fetchConversations.mock.calls[0][0].signal;
    streams[0].onopen?.();
    expect(signal.aborted).toBe(false);
    apiMocks.fetchAuthStatus.mockReturnValueOnce(new Promise(() => {}));
    streams[0].onerror?.();
    await vi.advanceTimersByTimeAsync(3000);
    streams[1].onopen?.();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(apiMocks.fetchConversations).toHaveBeenCalledTimes(2);
  });

  it("reconnects if the proxy stops forwarding heartbeats", async () => {
    vi.useFakeTimers();
    renderRoutes(createTestClient());
    const streams = ChangeStream.connections;
    await vi.advanceTimersByTimeAsync(20_000);
    streams[0].dispatchEvent(new Event("heartbeat"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(streams[0].close).not.toHaveBeenCalled();
    expect(apiMocks.fetchConversations).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(8000);
    expect(streams[0].close).toHaveBeenCalledOnce();
    streams[1].onopen?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(apiMocks.fetchConversations).toHaveBeenCalledTimes(2);
  });

  it("disconnects while hidden and catches up after visibility and failed connections", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const view = renderRoutes(createTestClient());
    await view.findByText(conversation.title);
    vi.useFakeTimers();
    const streams = ChangeStream.connections;
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(streams[0].close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(streams).toHaveLength(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    streams[1].onopen?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(apiMocks.fetchConversations).toHaveBeenCalledTimes(2);
    apiMocks.fetchAuthStatus.mockRejectedValueOnce(new Error("Proxy unavailable"));
    streams[1].onerror?.();
    expect(streams[1].close).toHaveBeenCalledOnce();
    expect(streams).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3000);
    streams[2].onerror?.();
    await vi.advanceTimersByTimeAsync(3000);
    streams[3].onopen?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(apiMocks.fetchConversations).toHaveBeenCalledTimes(3);
    streams[3].onerror?.();
    view.unmount();
    await vi.advanceTimersByTimeAsync(3000);
    expect(streams).toHaveLength(4);
  });

  it("shows the page chrome and local skeleton during initial loading", () => {
    apiMocks.fetchConversations.mockImplementation(() => new Promise(() => {}));
    apiMocks.fetchConversationSources.mockImplementation(() => new Promise(() => {}));

    const view = renderRoutes(createTestClient());

    expect(view.getByPlaceholderText("Search conversations...")).toBeInTheDocument();
    expect(view.getByRole("link", { name: "Servers" })).toBeInTheDocument();
    expect(view.getByRole("status", { name: "Loading conversations" })).toBeInTheDocument();
    expect(view.getByRole("option", { name: "Loading sources..." })).toBeInTheDocument();
  });

  it("surfaces initial query failures instead of rendering an empty result", async () => {
    apiMocks.fetchConversations.mockRejectedValue(new Error("Conversations unavailable"));
    apiMocks.fetchConversationSources.mockRejectedValue(new Error("Sources unavailable"));

    const view = renderRoutes(createTestClient());

    expect(await view.findByText("Failed to load conversations.")).toBeInTheDocument();
    expect(await view.findByText("Failed to load conversation sources.")).toBeInTheDocument();
    expect(view.queryByText("No conversations found.")).not.toBeInTheDocument();
  });

  it("preserves the URL source selection while source options load", async () => {
    let resolveSources: ((value: { sources: string[] }) => void) | undefined;
    apiMocks.fetchConversations.mockResolvedValue({ conversations: [conversation], total: 1 });
    apiMocks.fetchConversationSources.mockImplementation(() => new Promise((resolve) => {
      resolveSources = resolve;
    }));

    const view = renderRoutes(createTestClient(), "/conversations?source=discord");
    const sourceSelect = view.getByRole("combobox", { name: "Conversation source" });

    expect(sourceSelect).toHaveValue("discord");
    expect(view.getByRole("option", { name: "Discord" })).toBeInTheDocument();

    if (!resolveSources) throw new Error("Source query did not start");
    resolveSources({ sources: ["discord", "facebook"] });

    await view.findByRole("option", { name: "All sources" });
    expect(sourceSelect).toHaveValue("discord");
  });

  it("keeps placeholder rows visible while a filter request is pending", async () => {
    apiMocks.fetchConversations.mockImplementation(() => new Promise(() => {}));
    apiMocks.fetchConversationSources.mockImplementation(() => new Promise(() => {}));

    const client = createTestClient();
    client.setQueryData(
      queryKeys.conversations({
        scope: "messages",
        search: undefined,
        source: undefined,
        limit: CONVERSATIONS_PAGE_SIZE,
        offset: 0,
      }),
      { conversations: [conversation], total: 1 },
    );
    client.setQueryData(queryKeys.conversationSources("messages"), { sources: ["discord"] });

    const view = renderRoutes(client);
    const searchInput = await view.findByPlaceholderText("Search conversations...");
    vi.useFakeTimers();
    fireEvent.input(searchInput, {
      target: { value: "Alice" },
    });
    await vi.advanceTimersByTimeAsync(300);

    expect(apiMocks.fetchConversations).toHaveBeenCalledWith({
      scope: "messages",
      search: "Alice",
      source: undefined,
      limit: CONVERSATIONS_PAGE_SIZE,
      offset: 0,
      signal: expect.anything(),
    });
    expect(view.getByText("Alice and Bob")).toBeInTheDocument();
    expect(view.queryByRole("status", { name: "Loading conversations" })).not.toBeInTheDocument();
    expect(view.container.querySelector("[aria-busy='true']")).toBeInTheDocument();
  });

  it("redirects old Messages links filtered to an AI source to the page that lists it", async () => {
    apiMocks.fetchCodingAgentConversations.mockResolvedValue({ conversations: [], total: 0 });
    apiMocks.fetchCodingAgentConversationFilters.mockResolvedValue({ sources: [], projects: [], unassigned: 0 });
    apiMocks.fetchConversations.mockResolvedValue({ conversations: [], total: 0 });
    apiMocks.fetchConversationSources.mockResolvedValue({ sources: [] });

    const coding = renderRoutes(createTestClient(), "/conversations?source=claude-code&search=build");
    expect(await coding.findByTestId("location")).toHaveTextContent("/coding/conversations?search=build&source=claude-code");
    cleanup();

    const chats = renderRoutes(createTestClient(), "/conversations?source=chatgpt");
    expect(await chats.findByTestId("location")).toHaveTextContent("/ai-chats?source=chatgpt");
    expect(apiMocks.fetchConversations).not.toHaveBeenCalledWith(expect.objectContaining({ scope: "messages", source: "chatgpt" }));
  });

  it("lists chat assistants through the assistants scope without project controls", async () => {
    apiMocks.fetchConversations.mockResolvedValue({
      conversations: [{ ...conversation, source: "chatgpt", title: "Recipe ideas" }],
      total: 1,
    });
    apiMocks.fetchConversationSources.mockResolvedValue({ sources: ["chatgpt", "claude"] });

    const view = renderRoutes(createTestClient(), "/ai-chats");

    expect(await view.findByText("Recipe ideas")).toBeInTheDocument();
    expect(apiMocks.fetchConversations).toHaveBeenCalledWith(expect.objectContaining({ scope: "assistants" }));
    expect(apiMocks.fetchConversationSources).toHaveBeenCalledWith("assistants", expect.anything());
    expect(view.getByPlaceholderText("Search AI chats...")).toBeInTheDocument();
    expect(view.queryByRole("button", { name: /^Coding project/ })).not.toBeInTheDocument();
    expect(view.queryByRole("link", { name: "Servers" })).not.toBeInTheDocument();
  });

  it("filters coding agent sessions by project and the unassigned bucket", async () => {
    apiMocks.fetchCodingAgentConversations.mockResolvedValue({ conversations: [codingConversation], total: 1 });
    apiMocks.fetchCodingAgentConversationFilters.mockResolvedValue({
      sources: ["claude-code", "codex"],
      projects: [{ name: "example-app", count: 3 }],
      unassigned: 2,
    });

    const view = renderRoutes(createTestClient(), "/coding/conversations");

    expect(await view.findByText("Fix the build")).toBeInTheDocument();
    // Project shows on the row.
    expect(view.getByText("example-app")).toBeInTheDocument();

    const projectSelect = view.getByRole("button", { name: /^Coding project/ });
    fireEvent.keyDown(projectSelect, { key: "ArrowDown" });
    await screen.findByRole("option", { name: "example-app (3)" });
    expect(screen.getByRole("option", { name: "No project (2)" })).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("option", { name: "example-app (3)" }), { key: "Enter" });
    await vi.waitFor(() => {
      expect(apiMocks.fetchCodingAgentConversations).toHaveBeenLastCalledWith(expect.objectContaining({
        project: "example-app",
        unassigned: undefined,
        offset: 0,
      }));
    });
    expect(view.getByTestId("location")).toHaveTextContent("project=example-app");

    fireEvent.keyDown(projectSelect, { key: "ArrowUp" });
    fireEvent.keyDown(screen.getByRole("option", { name: "No project (2)" }), { key: "Enter" });
    await vi.waitFor(() => {
      expect(apiMocks.fetchCodingAgentConversations).toHaveBeenLastCalledWith(expect.objectContaining({
        project: undefined,
        unassigned: true,
      }));
    });
    expect(view.getByTestId("location")).toHaveTextContent("unassigned=1");
  });

  it("updates project counts when the filters refresh", async () => {
    apiMocks.fetchCodingAgentConversations.mockResolvedValue({ conversations: [codingConversation], total: 1 });
    apiMocks.fetchCodingAgentConversationFilters.mockResolvedValue({
      sources: ["codex"], projects: [{ name: "example-app", count: 1 }], unassigned: 0,
    });
    const client = createTestClient();
    const view = renderRoutes(client, "/coding/conversations");
    fireEvent.keyDown(await view.findByRole("button", { name: /Coding project All projects/ }), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "example-app (1)" }), { key: "Enter" });

    client.setQueryData(queryKeys.codingAgentConversationFilters(), {
      sources: ["codex"], projects: [{ name: "example-app", count: 3 }], unassigned: 0,
    });
    expect(await view.findByRole("button", { name: "Coding project example-app (3)" })).toBeInTheDocument();
  });

  it("restores the project filter from the URL and keeps it once filters load", async () => {
    let resolveFilters: ((value: unknown) => void) | undefined;
    apiMocks.fetchCodingAgentConversations.mockResolvedValue({ conversations: [codingConversation], total: 1 });
    apiMocks.fetchCodingAgentConversationFilters.mockImplementation(() => new Promise((resolve) => {
      resolveFilters = resolve;
    }));

    const view = renderRoutes(createTestClient(), "/coding/conversations?project=example-app&source=codex");
    const projectSelect = view.getByRole("button", { name: /^Coding project/ });

    expect(projectSelect).toHaveTextContent("example-app");
    if (!resolveFilters) throw new Error("Filter query did not start");
    resolveFilters({ sources: ["codex"], projects: [{ name: "other-app", count: 4 }, { name: "example-app", count: 3 }], unassigned: 0 });
    await vi.waitFor(() => expect(projectSelect).toHaveTextContent("example-app (3)"));
    await vi.waitFor(() => {
      expect(apiMocks.fetchCodingAgentConversations).toHaveBeenCalledWith(expect.objectContaining({
        project: "example-app",
        source: "codex",
      }));
    });
  });
});
