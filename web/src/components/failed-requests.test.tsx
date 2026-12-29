import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { type Component, Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNEXPECTED_ERROR } from "@shared/api-error";
import GmailSearchReview from "../platforms/google/gmail/GmailSearchReview";
import DiscordServerView from "../platforms/discord/DiscordServerView";
import AttachmentsView from "./AttachmentsView";
import ContactSelector from "./ContactSelector";
import ContactsView from "./ContactsView";
import EvalView from "./EvalView";
import EventRedirect from "./EventRedirect";
import Layout from "./Layout";
import McpSessionDetailView from "./McpSessionDetailView";
import McpSessionsView from "./McpSessionsView";
import SearchView from "./SearchView";
import DateSidebar from "./timeline/DateSidebar";
import DayHealthPanel from "./timeline/DayHealthPanel";
import JournalPane from "./timeline/JournalPane";
import SummaryPane from "./timeline/SummaryPane";

const contact = {
  id: 1, display_name: "Alice Example", notes: null, date_of_birth: null, hidden: 0, is_self: 0,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
};
const person = {
  identifier: "discord:bob", platform: "discord", platformId: "bob", displayName: "Bob Example",
  username: null, eventCount: 3, avatarUrl: null,
};
const noEvents = { events: [], count: 0, nextCursor: null };

/** What a working server with little in it says. */
const defaults: Record<string, unknown> = {
  "/api/auth/status": { authenticated: true, authEnabled: true },
  "/api/stats": { total_events: 24, sources: [{ source: "discord", type: "message:dm", count: 24 }], date_range: {} },
  "/api/contacts": { contacts: [{ ...contact, identityCount: 0, eventCount: 0, avatarUrl: null }] },
  "/api/contacts/1": { contact, identities: [], memories: [], avatarUrl: null, memoryNoteCount: 0 },
  "/api/contacts/1/events": noEvents,
  "/api/contacts/1/suggestions": { suggestions: [], count: 0 },
  "/api/contacts/1/conversations": { conversations: [] },
  "/api/contacts/3": { contact: { ...contact, id: 3, display_name: "Owner", is_self: 1 }, identities: [], memories: [], avatarUrl: null, memoryNoteCount: 0 },
  "/api/contacts/3/events": noEvents,
  "/api/contacts/3/suggestions": { suggestions: [], count: 0 },
  "/api/contacts/3/conversations": { conversations: [] },
  "/api/contacts/3/spotify-summary": { summary: null },
  "/api/identities/unlinked": { identities: [] },
  "/api/identities/skipped": { identities: [] },
  "/api/identities/link-suggestions": { suggestions: [] },
  "/api/identities/events": noEvents,
  "/api/identities/resolve": { resolved: {} },
  "/api/recent": noEvents,
  "/api/day/2026-01-01/health": { date: "2026-01-01", hasData: false, healthMetrics: {}, outOfRangeCount: 0, totalMetricCount: 0 },
  "/api/timeline/date-index": { dates: [{ date: "2026-01-01", eventCount: 3 }] },
  "/api/summary/models": { models: [] },
  "/api/attachments": { attachments: [], nextCursor: null },
  "/api/attachments/stats": { total: 0, described: 0, bySource: [], byMime: [], byModel: [] },
  "/api/attachments/description-history": { points: [] },
  "/api/mcp/sessions": { sessions: [], count: 0 },
  "/api/mcp/checkpoints": { checkpoints: [], new_checkpoint_days: 7 },
  "/api/eval/cases": { cases: [] },
};

let responses: Record<string, unknown>;
let failing: Set<string>;
/** Paths answered since the last failure was cleared. */
let answered: Set<string>;
/** `METHOD /path` of each request that changes something. */
let changes: string[];

beforeEach(() => {
  responses = { ...defaults };
  failing = new Set();
  answered = new Set();
  changes = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (init?.method && init.method !== "GET" && !pathname.endsWith("/resolve")) changes.push(`${init.method} ${pathname}`);
    if (failing.has(pathname)) return Response.json({ error: "Synthetic outage" }, { status: 503 });
    answered.add(pathname);
    return pathname in responses
      ? Response.json(responses[pathname])
      : Response.json({ error: "Not found" }, { status: 404 });
  }));
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function open(component: Component, path = "/", route = "*all") {
  const history = createMemoryHistory();
  history.set({ value: path, replace: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const View = component;
  render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}>
        <Route path={route} component={() => <Suspense><View /></Suspense>} />
      </MemoryRouter>
    </QueryClientProvider>
  ));
  return client;
}

interface Case {
  view: string;
  fails: string;
  component: Component;
  path?: string;
  route?: string;
  says: string;
  /** Text that would claim there is nothing here, or that it is still on its way. */
  not?: string | RegExp;
}

const DATE = "2026-01-01";
const Journal = () => <JournalPane date={DATE} onClose={() => {}} />;
const model = { id: "test/model", name: "Model", price: "", contextLength: 4096, provider: "test" };

const cases: Case[] = [
  { view: "contact events", fails: "/api/contacts/1/events", component: ContactsView, path: "/contacts?id=1", says: "Couldn’t load recent events.", not: "No events found" },
  { view: "one contact", fails: "/api/contacts/1", component: ContactsView, path: "/contacts?id=1", says: "Couldn’t load this contact.", not: "Contact not found" },
  { view: "a contact's suggested identities", fails: "/api/contacts/1/suggestions", component: ContactsView, path: "/contacts?id=1", says: "Couldn’t load suggested identities." },
  { view: "a contact's conversations", fails: "/api/contacts/1/conversations", component: ContactsView, path: "/contacts?id=1", says: "Couldn’t load conversations." },
  { view: "the owner's Spotify activity", fails: "/api/contacts/3/spotify-summary", component: ContactsView, path: "/contacts?id=3", says: "Couldn’t load Spotify activity." },
  { view: "unlinked people", fails: "/api/identities/unlinked", component: ContactsView, path: "/contacts?view=unlinked", says: "Couldn’t load unlinked people.", not: "All people have been linked!" },
  { view: "link suggestions", fails: "/api/identities/link-suggestions", component: ContactsView, path: "/contacts?view=unlinked", says: "Couldn’t load link suggestions.", not: "All people have been linked!" },
  { view: "skipped people", fails: "/api/identities/skipped", component: ContactsView, path: "/contacts?view=skipped", says: "Couldn’t load skipped people.", not: "No skipped identities" },
  { view: "an unlinked person's events", fails: "/api/identities/events", component: ContactsView, path: "/contacts?view=unlinked&unlinked=discord:bob&source=discord", says: "Couldn’t load recent events.", not: "No events found" },
  { view: "contact choices", fails: "/api/contacts", component: () => <ContactSelector selectedContactIds={[]} onChange={() => {}} />, says: "Couldn’t load contacts." },
  { view: "stats in the sidebar", fails: "/api/stats", component: Layout, says: "Couldn’t load totals.", not: "Loading…" },
  { view: "day health", fails: "/api/day/2026-01-01/health", component: () => <DayHealthPanel date={DATE} />, says: "Couldn’t load vitals." },
  { view: "the journal's AI models", fails: "/api/summary/models", component: Journal, says: "Couldn’t load AI models.", not: /AI models unavailable|Start journaling/ },
  { view: "the summary's AI models", fails: "/api/summary/models", component: () => <SummaryPane date={DATE} onClose={() => {}} />, says: "Couldn’t load AI models.", not: /AI summaries unavailable|No summary available/ },
  { view: "the days with activity", fails: "/api/timeline/date-index", component: () => <DateSidebar selectedDate={DATE} onSelectDate={() => {}} />, says: "Couldn’t load active days." },
  { view: "an event link", fails: "/api/events/1", component: EventRedirect, path: "/event/1", route: "/event/:id", says: "Couldn’t load event #1.", not: /not found|Redirecting/ },
  { view: "a Discord server", fails: "/api/discord/servers/1", component: DiscordServerView, path: "/server/discord/1", route: "/server/:source/:id", says: "Couldn’t load this server.", not: "Server not found" },
  { view: "the attachments' sources", fails: "/api/attachments/stats", component: AttachmentsView, says: "Couldn’t load sources." },
  { view: "eval cases", fails: "/api/eval/cases", component: EvalView, says: "Couldn’t load eval cases.", not: "No eval cases yet." },
];

describe("failed requests", () => {
  it.each(cases)("$view: reports the failure, then recovers", async ({ fails, component, path, route, says, not }) => {
    failing.add(fails);
    open(component, path, route);

    const alert = (await screen.findByText(says, { exact: false })).closest('[role="alert"]') as HTMLElement;
    expect(alert).toBeVisible();
    if (not) expect(screen.queryByText(not)).toBeNull();

    failing.clear();
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(answered).toContain(fails));
    await waitFor(() => expect(screen.queryByText(says, { exact: false })).toBeNull());
  });

  it("reports a day's failed journal instead of inviting a new one", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => String(input).startsWith("/api/summary/models")
      ? Response.json({ models: [model] })
      : Response.json({ error: "Synthetic outage" }, { status: 503 }));
    open(Journal);
    expect(await screen.findByText("Couldn’t load this day’s journal.", { exact: false })).toBeVisible();
    expect(screen.queryByText("Start journaling about your day")).toBeNull();
  });

  it("reports failed MCP sessions without saying there are none", async () => {
    failing.add("/api/mcp/sessions");
    open(McpSessionsView);
    expect(await screen.findByText("Failed to load MCP sessions.")).toBeVisible();
    expect(screen.queryByText(/No MCP sessions recorded yet/)).toBeNull();
  });

  it("reports a failed MCP session without saying it does not exist", async () => {
    failing.add("/api/mcp/sessions/1");
    open(McpSessionDetailView, "/mcp-sessions/1", "/mcp-sessions/:id");
    expect(await screen.findByText("Failed to load MCP session.")).toBeVisible();
    expect(screen.queryByText("MCP session not found.")).toBeNull();
  });

  it("keeps search usable when stats fail, and says why sources have no suggestions", async () => {
    failing.add("/api/stats");
    open(SearchView);
    const input = await screen.findByRole("combobox", { name: "Search timeline" });
    fireEvent.input(input, { target: { value: "source:", selectionStart: 7 } });
    expect(await screen.findByText("Couldn’t load sources and types.", { exact: false })).toBeVisible();

    failing.clear();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("option", { name: /discord/i })).toBeVisible();
  });

  it("keeps found results when a later request for them fails", async () => {
    const event = {
      id: 7, source: "discord", source_id: "7", source_account: null, type: "message:dm", timestamp: "2026-01-01T09:00:00Z",
      title: "Alice Example", content: "Lunch at noon?", people: null, tags: null, raw_data: null, conversation_id: "1",
    };
    responses["/api/search"] = { events: [event], count: 1, nextCursor: "next" };
    const client = open(SearchView, "/search?q=lunch");
    expect(await screen.findByText(/at noon\?/)).toBeVisible();
    failing.add("/api/search");
    await client.refetchQueries({ queryKey: ["searchEvents"] });
    expect(await screen.findByText(/Synthetic outage/)).toBeVisible();
    expect(screen.getByText(/at noon\?/)).toBeVisible();
  });

  it("says when a contact does not exist", async () => {
    open(ContactsView, "/contacts?id=404");
    expect(await screen.findByText("Contact not found")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps loaded data on screen when a later refresh fails", async () => {
    responses["/api/contacts/1/conversations"] = {
      conversations: [{
        source: "discord", sourceAccount: null, conversationId: "1", title: "Lunch plans",
        messageCount: 3, firstMessage: null, lastMessage: null,
      }],
    };
    const client = open(ContactsView, "/contacts?id=1");
    await screen.findByText("Lunch plans");
    for (const path of Object.keys(responses)) failing.add(path);
    await client.refetchQueries();
    expect(client.getQueryCache().getAll().filter((query) => query.state.status === "error").length).toBeGreaterThan(5);
    expect(screen.getByText("Lunch plans")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Alice Example" })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("sharing Gmail with a chat", () => {
  const review = {
    id: "request-1", purpose: "Plan a trip", query: "tickets", account: "alice@example.com", expires: Date.now() + 60_000,
    target: { environmentId: "1", project: { id: "trips", title: "Trips" }, chat: { id: "plan", title: "Plan" } },
  };

  it.each([
    ["an error page", () => new Response("<h1>Bad Gateway</h1>", { status: 502 }), /^Delivery unconfirmed/],
    ["an unexplained failure", () => Response.json({ error: UNEXPECTED_ERROR }, { status: 500 }), /^Delivery unconfirmed/],
    ["a refusal", () => Response.json({ error: "Nothing was shared." }, { status: 409 }), /^Nothing was shared/],
  ])("after %s, says whether the emails may have been sent", async (_reply, reply, says) => {
    vi.mocked(fetch).mockImplementation(async (_url, init) =>
      JSON.parse(String(init?.body)).action === "sendOnce" ? reply() : Response.json(review));
    open(GmailSearchReview, "/gmail/review#request-1");
    fireEvent.click(await screen.findByRole("button", { name: "Search & send once" }));
    expect(await screen.findByText(says)).toBeVisible();
  });
});

describe("failed changes", () => {
  it("puts a person back and says so when skipping them fails", async () => {
    responses["/api/identities/unlinked"] = { identities: [person] };
    failing.add("/api/identities/skip");
    open(ContactsView, "/contacts?view=unlinked");
    fireEvent.click(await screen.findByRole("button", { name: "Skip" }));
    expect(await screen.findByText("Synthetic outage")).toHaveAttribute("role", "alert");
    expect(screen.getByText("Bob Example")).toBeInTheDocument();
    expect(changes).toEqual(["POST /api/identities/skip"]);
  });

  it("opens the new contact when only linking it failed, so trying again cannot duplicate it", async () => {
    responses["/api/identities/unlinked"] = { identities: [person] };
    failing.add("/api/identities/discord%3Abob/link");
    open(ContactsView, "/contacts?view=unlinked");
    responses["/api/contacts"] = { ...(responses["/api/contacts"] as object), contact };
    const create = await screen.findByRole("button", { name: "Create Contact" });
    fireEvent.click(create);
    fireEvent.click(create);
    expect(await screen.findByRole("heading", { name: "Alice Example" })).toBeVisible();
    expect(await screen.findByText("Synthetic outage")).toHaveAttribute("role", "alert");
    expect(changes).toEqual(["POST /api/contacts", "POST /api/identities/discord%3Abob/link"]);
  });

  it("says how many people a partly failed Accept All left out", async () => {
    responses["/api/identities/link-suggestions"] = {
      suggestions: ["bob", "bobby"].map((id) => ({
        identity: { ...person, identifier: `discord:${id}`, platformId: id },
        contact: { id: 1, displayName: "Alice Example", identityCount: 0, eventCount: 0 },
      })),
    };
    responses["/api/identities/batch-link"] = {
      success: false, linked: 1, errors: [{ identifier: "discord:bobby", error: "Identity not found" }],
    };
    responses["/api/identities/unlinked"] = {
      identities: ["bob", "bobby"].map((id) => ({ ...person, identifier: `discord:${id}`, platformId: id })),
    };
    open(ContactsView, "/contacts?view=unlinked");
    fireEvent.click(await screen.findByRole("button", { name: "Accept All (2)" }));
    failing.add("/api/identities/unlinked").add("/api/identities/link-suggestions");
    expect(await screen.findByText("Couldn’t link 1 of 2 people: Identity not found")).toHaveAttribute("role", "alert");
    // Only the one left out comes back, even though the lists cannot be read again.
    expect(await screen.findByText("discord:bobby")).toBeInTheDocument();
    expect(screen.queryByText("discord:bob")).toBeNull();
  });

  it("keeps the form open when creating a contact fails", async () => {
    open(ContactsView, "/contacts");
    await screen.findByText("Alice Example");
    failing.add("/api/contacts");
    fireEvent.click(screen.getByRole("button", { name: "+ New" }));
    const dialog = screen.getByText("Create Contact").parentElement as HTMLElement;
    const [name] = within(dialog).getAllByRole("textbox");
    fireEvent.input(name as HTMLElement, { target: { value: "Bob Example" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Synthetic outage");
    expect(name).toHaveValue("Bob Example");
  });

  it("keeps the draft when adding a memory fails", async () => {
    failing.add("/api/contacts/1/memories");
    open(ContactsView, "/contacts?id=1");
    fireEvent.click(await screen.findByRole("button", { name: "+ Add" }));
    const input = screen.getByPlaceholderText("Enter a fact or memory...");
    fireEvent.input(input, { target: { value: "Likes tea" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("Synthetic outage")).toHaveAttribute("role", "alert");
    expect(input).toHaveValue("Likes tea");
  });

  it("keeps a failed memory with the contact it was for", async () => {
    const carol = { ...contact, id: 2, display_name: "Carol Example" };
    responses["/api/contacts"] = {
      contacts: [contact, carol].map((row) => ({ ...row, identityCount: 0, eventCount: 0, avatarUrl: null })),
    };
    responses["/api/contacts/2"] = { ...(responses["/api/contacts/1"] as object), contact: carol };
    failing.add("/api/contacts/1/memories");
    open(ContactsView, "/contacts?id=1");
    fireEvent.click(await screen.findByRole("button", { name: "+ Add" }));
    const input = screen.getByPlaceholderText("Enter a fact or memory...");
    fireEvent.input(input, { target: { value: "Likes tea" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("Synthetic outage");

    fireEvent.pointerEnter(screen.getByRole("button", { name: /Carol Example/ }));
    await waitFor(() => expect(answered).toContain("/api/contacts/2"));
    fireEvent.click(screen.getByRole("button", { name: /Carol Example/ }));
    expect(await screen.findByRole("heading", { name: "Carol Example" })).toBeVisible();
    expect(screen.queryByText("Synthetic outage")).toBeNull();
    expect(screen.queryByDisplayValue("Likes tea")).toBeNull();
  });

  it("loads the unlinked list after a link that interrupted it fails", async () => {
    const link = Promise.withResolvers<Response>();
    const list = Promise.withResolvers<Response>();
    const respond = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    let lists = 0;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/link?") || url.endsWith("/link")) return link.promise;
      if (url.includes("/identities/unlinked") && ++lists === 1) return list.promise;
      return respond(input, init);
    });
    responses["/api/identities/unlinked"] = { identities: [person] };
    open(ContactsView, "/contacts?view=unlinked&unlinked=discord:bobby&source=discord");
    fireEvent.click(await screen.findByRole("button", { name: "Link to Existing..." }));
    fireEvent.click(await screen.findByRole("button", { name: /Alice Example/ }));
    link.resolve(Response.json({ error: "Synthetic outage" }, { status: 503 }));
    expect((await screen.findAllByText("Synthetic outage")).length).toBeGreaterThan(0);
    expect(await screen.findByText("Bob Example")).toBeInTheDocument();
    expect(screen.queryByText("Loading people...")).toBeNull();
  });

  it("stays signed in when signing out fails", async () => {
    failing.add("/api/auth/logout");
    open(Layout);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Couldn’t sign out. Try again."));
    expect(screen.queryByText("Enter password to continue")).toBeNull();
  });
});
