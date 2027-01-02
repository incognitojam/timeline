import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeStream } from "../../test/change-stream";
import { queryKeys } from "../lib/queries";
import type { TimelineEvent } from "../lib/types";
import ConversationView from "./ConversationView";
import PersonConversationView from "./PersonConversationView";
import ConversationsListView from "./ConversationsListView";
import ConversationPane from "./timeline/ConversationPane";

class NoopIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds = [];
  disconnect() {}
  observe() {}
  takeRecords() { return []; }
  unobserve() {}
}

// The header's count line; " loaded" is its own span so phones can drop it.
const loadedCount = (_: string, element: Element | null) =>
  element?.tagName === "P" && /messages loaded/.test(element.textContent ?? "");

function renderConversation(client: QueryClient, value = "/conversation/discord/conversation-1") {
  const history = createMemoryHistory();
  history.set({
    value,
    replace: true,
  });

  const view = render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}>
        <Route
          path="/conversation/:source/:conversationId"
          component={() => (
            <Suspense fallback={<div>Route fallback</div>}>
              <ConversationView />
            </Suspense>
          )}
        />
      </MemoryRouter>
    </QueryClientProvider>
  ));
  return Object.assign(view, { history });
}

describe("ConversationView", () => {
  beforeEach(ChangeStream.stub);

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function codingThread(source: string, nested = false) {
    const thread = "session:example";
    const event = (id: number, role: string, content: unknown[], parent?: string) => ({
      id, source, type: `${source}:message:${role}`, source_account: "example", conversation_id: thread,
      timestamp: `2026-08-01T12:00:0${id}Z`, title: "Offline readings", people: null,
      raw_data: JSON.stringify({ content, thread_id: thread, store: "v2", thread_deleted: false, parent_tool_use_id: parent }),
    });
    const events = [
      event(1, "user", [{ type: "text", text: "Check the chart" }]),
      event(2, "assistant", [{ type: "thinking", thinking: "Inspect chart" }]),
      event(3, "assistant", [{ type: "tool_use", id: "a", name: "Bash", input: { command: "bun test" } }]),
      event(4, "user", [{ type: "tool_result", tool_use_id: "a", content: "Tests completed" }]),
      event(5, "assistant", [
        { type: "text", text: "Chart fixed" },
        { type: "text", text: "![Rainfall](https://example.com/chart.png)" },
      ]),
      event(6, "assistant", [{ type: "tool_use", id: "b", name: "Task" }]),
      event(7, "assistant", [{ type: "text", text: "Checked separately" }], nested ? "b" : undefined),
    ];
    const t3ThreadUrl = source === "t3code" ? "t3code://threads/11111111-1111-4111-8111-111111111111/session%3Aexample" : undefined;
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/conversation/stats")) return Response.json({ participants: [], titles: [], activityByMonth: [] });
      const around = url.includes("/api/conversation/around");
      return Response.json({ title: "Offline readings", events: around ? events : [...events].reverse(),
        targetIndex: 3, nextCursor: null, hasBefore: false, hasAfter: false, t3ThreadUrl });
    });
    return thread;
  }

  function mediaConversation() {
    vi.stubGlobal("scrollTo", vi.fn());
    const files = ["image/png", "audio/wav", "video/mp4", "image/png"].map((mime, index) => ({
      id: index + 1, event_id: index === 2 ? 1 : index + 1, status: "stored", mime_type: mime,
      width: 1200, height: 800, file_size: 2048,
      filename: `Notes ${index + 1}.${mime.split("/")[1]}`, storage_path: `files/${index + 1}#notes`,
      description: index === 0 ? "Meeting agenda" : null, timestamp: "2026-08-01T12:00:00Z",
    }));
    const message = (id: number) => ({
      id, content: `Message ${id}`, source: "discord", conversation_id: "conversation-1",
      type: "message:group", timestamp: files[0].timestamp, people: null, raw_data: "{}",
    });
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input), location.origin);
      if (url.pathname === "/api/media/files/1%23notes") return { ok: true, blob: async () => new Blob(["png"]) };
      if (url.pathname === "/api/conversation/stats") {
        return Response.json({ totalMessages: 4, attachmentCount: 4, participants: [], titles: [], activityByMonth: [] });
      }
      if (url.pathname === "/api/conversation/media") {
        const mime = url.searchParams.get("mime") ?? "";
        return Response.json({ attachments: files.filter(file => file.mime_type.startsWith(mime)).reverse(), nextCursor: null });
      }
      if (url.searchParams.get("order") === "asc") {
        return Response.json({ events: [1, 2, 3, 4, 5].map(message), attachments: {}, nextCursor: null });
      }
      return Response.json({
        title: "Study group", events: [4, 3, 2, 1].map(message),
        attachments: Object.groupBy(files, file => file.event_id), nextCursor: null,
      });
    });
    const view = renderConversation(new QueryClient());
    const viewport = view.container.querySelector<HTMLElement>(".overflow-auto");
    if (viewport) viewport.scrollTo = vi.fn();
    return view;
  }

  it.each(["Close", "Escape", "Back", "background"])("returns focus to the image after %s", async intent => {
    mediaConversation();
    const link = await screen.findByRole("link", { name: "Meeting agenda" });
    link.focus();
    fireEvent.click(link);
    const dialog = await screen.findByRole("dialog", { name: "Notes 1.png" });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    if (intent === "Close") fireEvent.click(screen.getByRole("button", { name: "Close" }));
    if (intent === "Escape") fireEvent.keyDown(dialog, { key: "Escape" });
    if (intent === "Back") history.back();
    if (intent === "background") {
      const stage = within(dialog).getByRole("img", { name: "Meeting agenda" }).parentElement;
      if (!stage) throw new Error("Missing viewer background");
      stage.setPointerCapture = vi.fn();
      fireEvent.pointerDown(stage, { button: 0, pointerId: 1 });
      fireEvent.pointerUp(stage, { button: 0, pointerId: 1 });
      fireEvent.click(stage);
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(link).toHaveFocus());
  });

  it("shows just this message’s thumbnails, hides them on zoom and dismisses the menu before the viewer", async () => {
    mediaConversation();
    fireEvent.click(await screen.findByRole("link", { name: "Meeting agenda" }));
    const dialog = screen.getByRole("dialog");
    const viewer = within(dialog);
    const strip = () => viewer.queryByRole("group", { name: "Message attachments" });
    expect(strip()?.querySelectorAll("button")).toHaveLength(2);
    expect(viewer.getByRole("button", { name: "Notes 1.png" })).toHaveAttribute("aria-current", "true");
    const open = viewer.getByRole("link", { name: "Open in new tab" });
    expect(open).toHaveAttribute("target", "_blank");
    expect(open).toHaveAttribute("href", "/api/media/files/1%23notes");
    fireEvent.click(viewer.getByRole("button", { name: "Zoom in" }));
    expect(strip()).toBeNull();
    expect(viewer.queryByRole("button", { name: "Next" })).toBeNull();
    fireEvent.click(viewer.getByRole("button", { name: "Zoom out" }));
    fireEvent.click(viewer.getByRole("button", { name: "Notes 3.mp4" }));
    expect(dialog.querySelector("video[controls]")).toBeInTheDocument();
    expect(viewer.queryByRole("button", { name: "Zoom in" })).toBeNull();
    fireEvent.click(viewer.getByRole("button", { name: "Next" }));
    expect(strip()).toBeNull();
    fireEvent.click(viewer.getByRole("button", { name: "More" }));
    const menu = await viewer.findByRole("dialog", { name: "Media actions" });
    expect(within(menu).queryByRole("button", { name: "Share" })).toBeNull();
    fireEvent.click(within(menu).getByRole("button", { name: "Details" }));
    expect(menu).toHaveTextContent("Notes 4.png");
    expect(menu).toHaveTextContent("1200 × 800 (2.0 KB)");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    expect(dialog).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  it("offers sharing when the browser accepts this file type and passes the original file", async () => {
    const share = vi.fn<(data: ShareData) => Promise<void>>().mockResolvedValue(undefined);
    const canShare = ({ files }: ShareData) => files?.[0]?.type === "image/png";
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { share, canShare }));
    mediaConversation();
    fireEvent.click(await screen.findByRole("link", { name: "Meeting agenda" }));
    const more = screen.getByRole("button", { name: "More" });
    fireEvent.click(more);
    fireEvent.click(await screen.findByRole("button", { name: "Share" }));
    await waitFor(() => expect(share).toHaveBeenCalledOnce());
    const shared = share.mock.calls[0][0].files?.[0];
    expect(shared?.name).toBe("Notes 1.png");
    expect(shared?.type).toBe("image/png");
    expect(shared?.size).toBe(3);
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(more);
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps modified clicks native and browses a stable snapshot across a live replacement", async () => {
    const view = mediaConversation();
    const link = await screen.findByRole("link", { name: "Meeting agenda" });
    expect(link).toHaveAttribute("href", "/api/media/files/1%23notes");
    expect(link).toHaveAttribute("target", "_blank");
    for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
      expect(fireEvent.click(link, modifiers)).toBe(true);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(view.container.querySelector("video[controls]")).toBeInTheDocument();
    expect(view.container.querySelector("audio[controls]")).toBeInTheDocument();
    fireEvent.click(link);
    const dialog = screen.getByRole("dialog");
    const download = screen.getByRole("link", { name: "Download" });
    expect(download).toHaveAttribute("download", "Notes 1.png");
    expect(download).toHaveAttribute("href", link.getAttribute("href"));
    expect(screen.getByRole("button", { name: "Previous" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(screen.getByRole("status")).toHaveTextContent("1 / 3");
    const image = within(dialog).getByRole("img", { name: "Meeting agenda" });
    ChangeStream.connections[0].onopen?.();
    await view.findByText("Message 5");
    expect(link).not.toBeInTheDocument();
    expect(within(dialog).getByRole("img", { name: "Meeting agenda" })).toBe(image);
    fireEvent.error(image);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t load this image");
    expect(download).toHaveAttribute("download", "Notes 1.png");
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(dialog.querySelector("video[controls]")).toHaveAttribute("src", "/api/media/files/3%23notes");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("button", { name: "Next" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(download).toHaveAttribute("download", "Notes 4.png");
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(screen.getByRole("status")).toHaveTextContent("2 / 3");
    history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("uses only filtered Media tiles in display order and hides navigation for a lone video", async () => {
    const view = mediaConversation();
    fireEvent.click(await screen.findByRole("button", { name: "Media" }));
    fireEvent.click(screen.getByRole("button", { name: "Images" }));
    const tile = await waitFor(() => {
      const link = view.container.querySelector('a.group[href="/api/media/files/1%23notes"]');
      if (!link) throw new Error("Missing image tile");
      return link;
    });
    expect(fireEvent.click(tile, { metaKey: true })).toBe(true);
    fireEvent.click(tile);
    expect(screen.getByRole("status")).toHaveTextContent("2 / 2");
    expect(screen.queryByRole("group", { name: "Message attachments" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowLeft" });
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Notes 4.png");
    history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: "Videos" }));
    const video = await screen.findByRole("link", { name: "Notes 3.mp4" });
    fireEvent.click(video);
    expect(screen.getByRole("dialog").querySelector("video[controls]")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("preserves the playing row and revealed spoiler while updating reactions, text and attachments", async () => {
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const message = (id: number, content: string) => ({
      id, content, source: "discord", source_account: "secondary", conversation_id: "conversation-1", type: "message:group",
      timestamp: "2026-08-01T12:00:00.000Z", raw_data: "{}", people: null,
    });
    const refreshedAccounts: (string | null)[] = [];
    const note = message(1, "Voice ||spoiler||");
    const audio = (id: number) => [{ id, status: "stored", filename: "note.wav", mime_type: "audio/wav", storage_path: "note.wav" }];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/conversation/stats") return Response.json({ totalMessages: 2, attachmentCount: 2, participants: [], titles: [], activityByMonth: [] });
      if (url.pathname === "/api/conversation/around") return Response.json({
        events: [note, message(2, "Original")], attachments: { 1: audio(1), 2: audio(2) },
        targetIndex: 0, hasBefore: false, hasAfter: false,
      });
      if (url.pathname === "/api/conversation") refreshedAccounts.push(url.searchParams.get("sourceAccount"));
      return Response.json({
        events: [
          { ...note, raw_data: JSON.stringify({ reactions: [{ emoji: { name: "🎉" }, count: 2 }] }) },
          { ...message(2, "Revised"), version_count: 1, source_deleted_observed_at: "2026-08-01T12:01:00Z" },
        ],
        attachments: { 1: audio(1) }, nextCursor: null,
      });
    });
    const view = renderConversation(new QueryClient(), "/conversation/discord/conversation-1#event-1");
    const spoiler = await view.findByRole("button", { name: "Reveal spoiler" });
    const player = view.container.querySelector("#event-1 audio");
    expect(player).toBeInTheDocument();
    expect(view.container.querySelector("#event-2 audio")).toBeInTheDocument();
    spoiler.focus();
    fireEvent.click(spoiler);
    const viewport = spoiler.closest<HTMLElement>(".overflow-auto");
    if (viewport) viewport.scrollTo = vi.fn();
    ChangeStream.connections[0].onopen?.();
    expect(await view.findByText("🎉")).toBeVisible();
    expect(refreshedAccounts).toEqual(["secondary"]);
    expect(view.container.querySelector("#event-1 audio")).toBe(player);
    expect(spoiler).toHaveFocus();
    expect(spoiler).toHaveTextContent("spoiler");
    expect(view.getByText("Revised")).toBeVisible();
    expect(view.getByText("(edited)")).toBeVisible();
    expect(view.getByText("deleted")).toBeVisible();
    expect(view.container.querySelector("#event-2 audio")).toBeNull();
  });

  it("starts a fresh request when reopening while the same cursor is still being fetched", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const thread = codingThread("claude-code");
    const url = `/conversation/claude-code/${thread}#event-7`;
    const fetchPage = window.fetch;
    const requests: RequestInit[] = [];
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit) => {
      if (!String(input).includes("order=asc")) return fetchPage(input, init);
      requests.push(init);
      cursors.push(new URL(String(input), window.location.origin).searchParams.get("cursor"));
      return new Promise<Response>(() => {});
    });
    const first = renderConversation(client, url);
    ChangeStream.connections[0].onopen?.();
    await waitFor(() => expect(requests).toHaveLength(1));
    first.unmount();
    renderConversation(client, url);
    await waitFor(() => expect(ChangeStream.connections).toHaveLength(2));
    ChangeStream.connections[1].onopen?.();
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(cursors).toEqual(["2026-08-01T12:00:07Z_7", "2026-08-01T12:00:07Z_7"]);
    expect(requests[0].signal?.aborted).toBe(true);
    expect(requests[1].signal?.aborted).toBe(false);
  });

  it("folds activity between messages and preserves tool results and export selection", async () => {
    const thread = codingThread("t3code");
    const view = renderConversation(new QueryClient(), `/conversation/t3code/${encodeURIComponent(thread)}`);
    const activity = await view.findByRole("button", { name: "1 command" });
    expect(view.getByText("Check the chart")).toBeVisible();
    expect(view.getByText("Chart fixed")).toBeVisible();
    expect(view.getByRole("img", { name: "Rainfall" })).toBeVisible();
    expect(view.getByRole("link", { name: "Open in T3" })).toHaveAttribute("href",
      "t3code://threads/11111111-1111-4111-8111-111111111111/session%3Aexample");
    expect(view.queryByText("Inspect chart")).toBeNull();
    fireEvent.click(activity);
    expect(view.getByText("Inspect chart")).toBeVisible();
    fireEvent.click(view.getByRole("button", { name: /bun test/ }));
    expect(view.getByText("Tests completed")).toBeVisible();
    expect(view.container.querySelector("#event-4")).toBeNull();
    fireEvent.click(activity);
    fireEvent.click(view.getByRole("button", { name: "Select messages to export" }));
    expect(view.container.querySelector("#event-3")).toBeVisible();
    expect(view.container.querySelector("#event-6")).toBeVisible();
    fireEvent.click(view.getByRole("button", { name: "Cancel export selection" }));
    expect(view.getByRole("button", { name: "1 command" })).toHaveAttribute("aria-expanded", "false");
  });

  it.each([4, 7])("reveals a linked Claude Code result or nested message (%i)", async id => {
    const thread = codingThread("claude-code", true);
    const view = renderConversation(new QueryClient(), `/conversation/claude-code/${thread}#event-${id}`);
    await waitFor(() => expect(view.container.querySelector(`#event-${id}`)).toBeVisible());
    expect(view.queryByRole("link", { name: "Open in T3" })).toBeNull();
    expect(view.container.querySelector(id === 4 ? "#event-6" : "#event-3")).toBeNull();
  });

  it("uses the reader in the day pane and opens the group containing its focused call", async () => {
    const thread = codingThread("codex");
    const view = render(() => (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Route path="/" component={() => <ConversationPane pane={{
            id: "example", conversationId: thread, conversationSource: "codex", conversationTitle: "Chart", focusEventId: 3,
          }} onClose={() => {}} />} />
        </MemoryRouter>
      </QueryClientProvider>
    ));
    const activity = await view.findByRole("button", { name: "1 command" });
    expect(activity).toHaveAttribute("aria-expanded", "true");
    expect(view.getByText("Rainfall")).toBeVisible();
    expect(view.container.querySelector('img[src^="https:"]')).toBeNull();
    expect(view.container.querySelector("#event-3")).toBeVisible();
    expect(view.container.querySelector("#event-6")).toBeNull();
    fireEvent.click(activity);
    expect(view.container.querySelector("#event-3")).toBeNull();
  });

  it("keeps playback and the recording link on a person's call without fetching its transcript", async () => {
    const call = { id: 41, type: "call:incoming", source: "phone", duration_ms: 60_000, timestamp: "2026-08-01T12:00:00Z" };
    const recording = {
      ...call, id: 42, source: "call-recordings", type: "recording:unknown", title: "Alice", people: null,
      raw_data: JSON.stringify({ file: "phone_20260801-120000.amr", app: "phone", playable: true }),
    };
    const fetchMock = vi.fn(async () => Response.json({ title: "Alice", events: [call], callRecordings: { 41: [recording] } }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const history = createMemoryHistory();
    history.set({ value: "/person/contact:7", replace: true });
    const view = render(() => (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter history={history}>
          <Route path="/person/:key" component={PersonConversationView} />
        </MemoryRouter>
      </QueryClientProvider>
    ));
    expect(await view.findByRole("link", { name: "Open recording →" })).toHaveAttribute("href", "/recordings?id=42");
    expect(view.getByText("Alice")).toHaveRole("heading");
    expect(view.getByLabelText("Recording playback")).toHaveAttribute("src", "/api/call-recordings/42/audio");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("starts with the sidebar closed at phone width", () => {
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL) => new Promise<Response>(() => {})));
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));

    const view = renderConversation(new QueryClient({ defaultOptions: { queries: { retry: false } } }));

    expect(view.getByRole("button", { name: "Show sidebar" })).toHaveAttribute("aria-expanded", "false");
    expect(view.queryByRole("button", { name: "Info" })).not.toBeInTheDocument();

    // Opening covers the conversation: focus moves into the panel and the rest is inert.
    const info = view.getByRole("button", { name: "Show sidebar" });
    fireEvent.click(info);
    expect(view.getByRole("button", { name: "Close sidebar" })).toHaveFocus();
    const conversation = info.closest(".relative.flex-1") as HTMLElement;
    expect(conversation.inert).toBe(true);

    fireEvent.click(view.getByRole("button", { name: "Close sidebar" }));
    expect(view.queryByRole("button", { name: "Info" })).not.toBeInTheDocument();
    expect(info).toHaveFocus();
    expect(conversation.inert).toBe(false);
  });

  it("keeps its page chrome visible while messages and stats are pending", async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = renderConversation(client);

    expect(view.getByRole("heading", { name: "Discord" })).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Info" })).toBeInTheDocument();
    expect(view.getByRole("button", { name: "Media" })).toBeInTheDocument();
    expect(view.getByText("Loading conversation...")).toBeInTheDocument();
    expect(view.queryByText("Route fallback")).not.toBeInTheDocument();

    fireEvent.click(view.getByRole("button", { name: "Media" }));

    expect(view.getByRole("button", { name: "Images" })).toBeInTheDocument();
    expect(view.getByText("Loading conversation...")).toBeInTheDocument();
    expect(view.queryByText("Route fallback")).not.toBeInTheDocument();

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.some((url) => url.includes("/api/conversation?"))).toBe(true);
      expect(urls.some((url) => url.includes("/api/conversation/stats?"))).toBe(true);
      expect(urls.some((url) => url.includes("/api/conversation/media?"))).toBe(true);
    });
  });

  it("marks a source-deleted message but keeps its content", async () => {
    const deletedEvent: TimelineEvent = {
      id: 9001,
      source: "discord",
      source_id: "message-9001",
      source_account: "test",
      type: "message:dm",
      timestamp: "2026-08-01T12:00:00.000Z",
      end_timestamp: null,
      duration_ms: null,
      title: "Test conversation",
      content: "hello from the archive",
      latitude: null,
      longitude: null,
      location_name: null,
      people: null,
      tags: null,
      raw_data: "{}",
      imported_at: "2026-08-01T12:00:00.000Z",
      import_batch: null,
      conversation_id: "conversation-1",
      source_deleted_observed_at: "2026-08-08T10:00:00.000Z",
    };
    const jsonResponse = (body: unknown) =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/conversation?")) {
        return jsonResponse({
          title: "Test conversation",
          events: [deletedEvent],
          nextCursor: null,
          server: null,
        });
      }
      if (url.includes("/api/conversation/stats?")) {
        return jsonResponse({
          totalMessages: 1,
          firstMessage: deletedEvent.timestamp,
          lastMessage: deletedEvent.timestamp,
          firstEventId: deletedEvent.id,
          lastEventId: deletedEvent.id,
          participants: [],
          attachmentCount: 0,
          activityByMonth: [],
          titles: [],
          tokenUsage: null,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = renderConversation(client);

    expect(await view.findByText("hello from the archive")).toBeInTheDocument();
    expect(view.getByText("deleted")).toBeInTheDocument();
    expect(view.container.querySelector("#event-9001 .flex-1")).toHaveClass("border-l-2", "opacity-70");
  });
  it("opens a participant's contact by id, whichever identity the row shows", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!String(input).includes("/api/conversation/stats?")) return new Promise<Response>(() => {});
      return Promise.resolve(Response.json({
        totalMessages: 3,
        firstMessage: null,
        lastMessage: null,
        firstEventId: null,
        lastEventId: null,
        participants: [{ identifier: "contact:42", name: "Alice", contactId: 42, avatarUrl: null, count: 3 }],
        attachmentCount: 0,
        activityByMonth: [],
        titles: [],
        tokenUsage: null,
      }));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const view = renderConversation(new QueryClient({ defaultOptions: { queries: { retry: false } } }));

    fireEvent.click(await view.findByRole("button", { name: "Alice" }));

    await waitFor(() => expect(view.history.get()).toBe("/contacts?id=42"));
  });

  it.each([
    { jid: "120363000000000001@g.us", loading: "WhatsApp" },
    { jid: "+447700900001", loading: "+447700900001" },
  ])("titles a day pane opened from an event link of $jid from the focused message response", async ({ jid, loading }) => {
    const pane = {
      id: "pane", conversationSource: "whatsapp", conversationId: jid, conversationTitle: jid,
      conversationSourceAccount: "owner", focusEventId: 42,
    };
    const response = Promise.withResolvers<Response>();
    const fetchMock = vi.fn((_input: RequestInfo | URL) => response.promise);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const view = render(() => (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Route path="/" component={() => <ConversationPane pane={pane} onClose={() => {}} />} />
        </MemoryRouter>
      </QueryClientProvider>
    ));
    expect(view.getByRole("heading").textContent).toBe(loading);
    response.resolve(Response.json({
      title: "Alice", targetIndex: 0, hasBefore: false, hasAfter: false,
      events: [{
        id: 42, source: "whatsapp", source_account: "owner", conversation_id: jid, title: jid,
        type: "message:group", timestamp: "2026-08-01T12:00:00Z", content: "Hello", raw_data: "{}",
      }],
    }));
    expect(await view.findByRole("heading", { name: "Alice" })).toBeInTheDocument();
    expect(view.getByText("Hello")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    const url = new URL(String(fetchMock.mock.calls[0][0]), window.location.origin);
    expect(url.pathname).toBe("/api/conversation/around");
    expect(url.searchParams.get("sourceAccount")).toBe("owner");
    expect(url.searchParams.get("eventId")).toBe("42");
  });

  it("uses a directly linked WhatsApp message's account for both page directions, stats and media until navigation", async () => {
    const sentinels: Array<() => void> = [];
    vi.stubGlobal("IntersectionObserver", class extends NoopIntersectionObserver {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super();
        if (options?.root) sentinels.push(() => callback([{ isIntersecting: true } as IntersectionObserverEntry], this));
      }
    });
    const conversationId = "120363000000000001@g.us";
    const path = `/conversation/whatsapp/${encodeURIComponent(conversationId)}`;
    const older = "+447700900000";
    const newer = "+447700900009";
    const title = "Alice";
    const currentTitle = "Weekend plans";
    const message = (id: number, account: string) => ({
      id, source: "whatsapp", conversation_id: conversationId, source_account: account,
      type: "message:group", timestamp: "2026-08-01T12:00:00.000Z", content: `Message ${id}`, raw_data: "{}",
    });
    let respond: (response: Response) => void = () => {};
    const requests: URL[] = [];
    const subscriptions: string[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/conversation/around") return new Promise<Response>((resolve) => { respond = resolve; });
      if (url.pathname === "/api/conversation/refresh") return Promise.resolve(Response.json({ refreshable: false }));
      if (url.pathname === "/api/whatsapp/subscription") {
        subscriptions.push(url.search);
        return Promise.resolve(Response.json({ rows: [], direct: true, unavailable: "Multiple accounts" }));
      }
      requests.push(url);
      if (url.pathname === "/api/conversation/media") return Promise.resolve(Response.json({ attachments: [], nextCursor: null }));
      const scoped = url.searchParams.get("sourceAccount") === older;
      if (url.pathname === "/api/conversation/stats") return Promise.resolve(Response.json({
        totalMessages: scoped ? 3 : 1, participants: [], attachmentCount: 0, activityByMonth: [], titles: [],
      }));
      const id = url.searchParams.get("cursor") === "before" ? 41 : 43;
      return Promise.resolve(Response.json({
        title: scoped ? title : currentTitle, events: [scoped ? message(id, older) : message(77, newer)], nextCursor: null,
      }));
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderConversation(client, `${path}#event-42`);
    fireEvent.click(view.getByRole("button", { name: "Media" }));
    expect(subscriptions).toEqual([`?conversationId=${encodeURIComponent(conversationId)}`]);
    expect(requests).toEqual([]);
    respond(Response.json({
      title, events: [message(42, older)], targetIndex: 0, hasBefore: true, hasAfter: true,
      beforeCursor: "before", afterCursor: "after",
    }));
    expect(await view.findByRole("heading", { name: title })).toBeInTheDocument();
    await waitFor(() => expect(sentinels).toHaveLength(2));
    for (const intersect of sentinels) intersect();
    expect(await view.findByText("Message 41")).toBeInTheDocument();
    expect(await view.findByText("Message 43")).toBeInTheDocument();
    expect(requests.map(url => url.searchParams.get("cursor") ?? url.pathname).sort()).toEqual([
      "/api/conversation/media", "/api/conversation/stats", "after", "before",
    ]);
    for (const url of requests) expect(url.searchParams.get("sourceAccount")).toBe(older);
    expect(view.history.get()).toBe(`${path}#event-42`);

    requests.length = 0;
    view.history.set({ value: path });
    expect(await view.findByRole("heading", { name: currentTitle })).toBeInTheDocument();
    expect(await view.findByText("Message 77")).toBeInTheDocument();
    for (const url of requests) expect(url.searchParams.has("sourceAccount")).toBe(false);

    requests.length = 0;
    const previous = respond;
    view.history.set({ value: `${path}#event-99` });
    await waitFor(() => expect(respond).not.toBe(previous));
    respond(Response.json({ title: currentTitle, events: [], targetIndex: -1 }));
    expect(await view.findByText(/Could not find the linked WhatsApp message/)).toBeInTheDocument();
    expect(view.queryByRole("heading", { name: currentTitle })).not.toBeInTheDocument();
    expect(requests).toEqual([]);
  });

  it.each([false, true])("keeps the selected WhatsApp group's account out of the URL and in the header (shared transition %s)", async animated => {
    const transition = vi.fn((update: () => Promise<void>) => {
      const finished = update();
      return { ready: new Promise<void>(() => {}), finished, skipTransition: vi.fn() };
    });
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const source = "whatsapp";
    const conversationId = "120363000000000001@g.us";
    const sourceAccount = "+447700900000";
    const title = "Alice, Carol";
    let respond: (response: Response) => void = () => {};
    const conversations = [
      { ...listedConversation("Bob"), source, conversationId, sourceAccount: "+447700900009" },
      { ...listedConversation(title), source, conversationId, sourceAccount },
    ];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/conversations") return Promise.resolve(Response.json({ conversations, total: conversations.length }));
      if (url.pathname === "/api/conversation") return new Promise<Response>((resolve) => { respond = resolve; });
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);
    const history = createMemoryHistory();
    history.set({ value: "/conversations", replace: true });
    const view = render(() => (
      <QueryClientProvider client={client}>
        <MemoryRouter history={history}>
          <Route path="/conversations" component={ConversationsListView} />
          <Route path="/conversation/:source/:conversationId" component={ConversationView} />
        </MemoryRouter>
      </QueryClientProvider>
    ));
    const link = await view.findByRole("link", { name: /Alice/ });
    expect(link).toContainElement(view.getByText(title));
    expect(link).toHaveAttribute("href", "/conversation/whatsapp/120363000000000001%40g.us");
    if (animated) Object.defineProperty(document, "startViewTransition", { configurable: true, value: transition });
    try {
      fireEvent.click(link);
    } finally {
      if (animated) Reflect.deleteProperty(document, "startViewTransition");
    }
    expect(transition).toHaveBeenCalledTimes(animated ? 1 : 0);
    expect(await view.findByRole("heading", { name: title })).toBeInTheDocument();
    respond(Response.json({ title, events: [], nextCursor: null }));
    expect(await view.findByText(loadedCount)).toBeInTheDocument();
    expect(document.title).toBe(`${title} · Timeline`);
    for (const path of ["/api/conversation", "/api/conversation/stats"]) {
      const url = fetchMock.mock.calls.map(([input]) => new URL(String(input), window.location.origin)).find(url => url.pathname === path);
      expect(url?.searchParams.get("sourceAccount")).toBe(sourceAccount);
    }
  });

  it("takes its header and tab title from a cached list row until the messages load", async () => {
    let respond: (response: Response) => void = () => {};
    const fetchMock = vi.fn((input: RequestInfo | URL) => String(input).includes("/api/conversation?")
      ? new Promise<Response>((resolve) => { respond = resolve; })
      : new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.conversations({ scope: "messages", limit: 50, offset: 0 }), {
      conversations: [listedConversation("Study Group")],
      total: 1,
    });

    const view = renderConversation(client);
    expect(view.getByRole("heading", { name: "Study Group" })).toBeInTheDocument();
    expect(document.title).toBe("Study Group · Timeline");
    // The row's message count is the conversation's total, not what is loaded.
    expect(view.queryByText(loadedCount)).not.toBeInTheDocument();
    expect(view.getByRole("status", { name: "Loading conversation" })).toBeInTheDocument();

    respond(Response.json({ title: "Study Group (renamed)", events: [], nextCursor: null, server: null }));
    expect(await view.findByRole("heading", { name: "Study Group (renamed)" })).toBeInTheDocument();
    expect(view.getByText(loadedCount)).toHaveTextContent("0 messages loaded");
  });

  it("shows no message count when the first page fails to load", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input).includes("/api/conversation?")
      ? Promise.resolve(new Response("boom", { status: 500 }))
      : new Promise<Response>(() => {})));
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.conversations({ scope: "messages", limit: 50, offset: 0 }), {
      conversations: [listedConversation("Study Group")],
      total: 1,
    });

    const view = renderConversation(client);
    expect(await view.findByText(/^Error:/)).toBeInTheDocument();
    expect(view.getByRole("heading", { name: "Study Group" })).toBeInTheDocument();
    expect(view.queryByText(loadedCount)).not.toBeInTheDocument();
  });

  it("takes the title from the most recently fetched list holding the conversation", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.conversations({ scope: "messages", limit: 50, offset: 0 }), {
      conversations: [listedConversation("Old Name")], total: 1,
    }, { updatedAt: 1_000 });
    client.setQueryData(queryKeys.conversations({ scope: "messages", search: "new", limit: 50, offset: 0 }), {
      conversations: [listedConversation("New Name")], total: 1,
    }, { updatedAt: 2_000 });

    const view = renderConversation(client);
    expect(view.getByRole("heading", { name: "New Name" })).toBeInTheDocument();
  });

  it("ignores a cached list row once its list is invalidated", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.contactConversations(7), { conversations: [listedConversation("Hidden Friend")] });
    // Hiding a contact invalidates every query.
    await client.invalidateQueries();

    const view = renderConversation(client);
    expect(view.getByRole("heading", { name: "Discord" })).toBeInTheDocument();
    expect(view.queryByText("Hidden Friend")).not.toBeInTheDocument();
  });
});

function listedConversation(title: string) {
  return {
    source: "discord", sourceAccount: null, conversationId: "conversation-1", title,
    messageCount: 42, firstMessage: "2026-01-01T10:00:00.000Z", lastMessage: "2026-03-01T10:00:00.000Z",
  };
}
