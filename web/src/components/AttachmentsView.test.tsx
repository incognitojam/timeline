import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { cleanup, fireEvent, render, waitFor, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AttachmentsListResponse,
  AttachmentsStats,
} from "../lib/api";
import AttachmentsView from "./AttachmentsView";

class NoopIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds = [];
  disconnect() {}
  observe() {}
  takeRecords() {
    return [];
  }
  unobserve() {}
}

const STATS: AttachmentsStats = {
  total: 1234,
  byStatus: { pending: 3, stored: 1230, failed: 1, unrecoverable: 0 },
  distinctHashes: 1000,
  descriptionEligibleHashes: 500,
  describedHashes: 400,
  needingDescription: 100,
  descriptionFailures: { missing: 0, failed: 0 },
  byModel: [{ model: "test/model-a", count: 400 }],
  bySource: [
    { source: "discord", count: 800 },
    { source: "facebook", count: 434 },
    { source: "recall", count: 5000 },
  ],
};

const LIST: AttachmentsListResponse = {
  attachments: [
    {
      id: 1,
      eventId: 42,
      source: "discord",
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      fileSize: 2048,
      width: 800,
      height: 600,
      durationMs: null,
      storagePath: "media/photo.jpg",
      thumbhash: null,
      contentHash: "abc",
      status: "stored",
      timestamp: "2026-05-01T12:00:00Z",
      description: "A red bicycle",
      descriptionModel: "test/model-a",
    },
  ],
  nextCursor: null,
};

function renderView(client: QueryClient) {
  const history = createMemoryHistory();
  history.set({ value: "/attachments", replace: true });

  return render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}>
        <Route
          path="/attachments"
          component={() => (
            <Suspense fallback={<div>Route fallback</div>}>
              <AttachmentsView />
            </Suspense>
          )}
        />
      </MemoryRouter>
    </QueryClientProvider>
  ));
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

/** Stubs the attachment endpoints and returns the mock for URL assertions. */
function stubAttachmentsFetch() {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/attachments/stats")) return Promise.resolve(Response.json(STATS));
    return Promise.resolve(Response.json(LIST));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

type FetchMock = ReturnType<typeof stubAttachmentsFetch>;

/** `exclude_sources` on the most recent list request, or null if never sent. */
function latestExcludeSources(fetchMock: FetchMock): string | null {
  const listRequests = fetchMock.mock.calls
    .map(([input]) => new URL(String(input), "http://localhost"))
    .filter((url) => url.pathname === "/api/attachments");
  const latest = listRequests[listRequests.length - 1];
  return latest ? latest.searchParams.get("exclude_sources") : null;
}

function openSourceFilter(view: ReturnType<typeof renderView>) {
  fireEvent.click(view.getByRole("button", { name: /^Filter sources/ }));
}

describe("AttachmentsView", () => {
  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
    vi.stubGlobal("scrollTo", vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the header without suspending while data loads", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));

    const view = renderView(newClient());

    expect(view.getByText("Attachments")).toBeInTheDocument();
    expect(view.queryByText("Route fallback")).not.toBeInTheDocument();
  });

  it("renders an indexing shortcut, source filter, and a month-grouped attachment tile", async () => {
    const fetchMock = stubAttachmentsFetch();

    const view = renderView(newClient());

    expect(view.getByRole("link", { name: "Indexing" })).toHaveAttribute("href", "/settings/indexing");
    await view.findByTitle("A red bicycle");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("description-history"))).toBe(false);

    // Gallery filters use the shared, accessible segmented-control grammar.
    const mediaType = view.getByRole("radiogroup", { name: "Media type" });
    expect(within(mediaType).getByRole("radio", { name: "All" })).toBeChecked();
    expect(within(mediaType).getByRole("radio", { name: "Images" })).not.toBeChecked();
    expect(view.getByRole("radiogroup", { name: "Description status" })).toBeInTheDocument();

    // The first request excludes every default-hidden source.
    expect(latestExcludeSources(fetchMock)).toBe("google-location-sharing,recall,spotify-friends,steam-friends");

    // The shared source picker is populated from stats.bySource, including the
    // hidden recall row so it can be restored
    openSourceFilter(view);
    expect(view.getByRole("menuitemcheckbox", { name: /Discord/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(view.getByRole("menuitemcheckbox", { name: /Facebook/ })).toBeInTheDocument();
    expect(view.getByRole("menuitemcheckbox", { name: /Recall/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(view.getByText("800")).toBeInTheDocument();

    // Month header + tile links to the event page, description exposed via title
    expect(await view.findByText("May 2026")).toBeInTheDocument();
    const tile = view.getByTitle("A red bicycle");
    expect(tile).toHaveAttribute("href", "/event/42");
    expect(view.getByRole("img", { name: "photo.jpg" })).toHaveAttribute("loading", "lazy");
    expect(view.getByRole("img", { name: "photo.jpg" })).toHaveAttribute("fetchpriority", "low");
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/attachments?limit=40"))).toBe(true);
  });

  it("keeps the gallery mounted while the attachment model list loads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/summary/models") || /\/api\/attachments\/\d+$/.test(url)) {
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(Response.json(url.includes("/api/attachments/stats") ? STATS : LIST));
      }),
    );

    const view = renderView(newClient());
    const tile = await view.findByTitle("A red bicycle");

    fireEvent.click(tile);

    expect(document.querySelector("[role=dialog]")).toBeInTheDocument();
    expect(view.getByText("Attachments")).toBeInTheDocument();
    expect(view.queryByText("Route fallback")).not.toBeInTheDocument();
  });

  it("refetches with the sources hidden in the picker", async () => {
    const fetchMock = stubAttachmentsFetch();

    const view = renderView(newClient());
    expect(await view.findByText("May 2026")).toBeInTheDocument();

    openSourceFilter(view);

    // Un-hiding Recall keeps the legacy exclusions.
    fireEvent.click(view.getByRole("menuitemcheckbox", { name: /Recall/ }));
    await waitFor(() => expect(latestExcludeSources(fetchMock)).toBe("google-location-sharing,spotify-friends,steam-friends"));

    fireEvent.click(view.getByRole("menuitemcheckbox", { name: /Discord/ }));
    await waitFor(() => expect(latestExcludeSources(fetchMock)).toBe("discord,google-location-sharing,spotify-friends,steam-friends"));

    // Re-hiding recall keeps the existing exclusion, sorted for a stable key
    fireEvent.click(view.getByRole("menuitemcheckbox", { name: /Recall/ }));
    await waitFor(() => expect(latestExcludeSources(fetchMock)).toBe("discord,google-location-sharing,recall,spotify-friends,steam-friends"));
  });

  it("clears every source exclusion from the picker", async () => {
    const fetchMock = stubAttachmentsFetch();

    const view = renderView(newClient());
    expect(await view.findByText("May 2026")).toBeInTheDocument();
    expect(latestExcludeSources(fetchMock)).toBe("google-location-sharing,recall,spotify-friends,steam-friends");

    openSourceFilter(view);
    fireEvent.click(view.getByRole("menuitem", { name: "Clear all filters" }));

    await waitFor(() => expect(latestExcludeSources(fetchMock)).toBe(""));
    expect(view.getByRole("button", { name: "Filter sources" })).toBeInTheDocument();
    expect(
      view.queryByRole("menuitem", { name: "Clear all filters" }),
    ).not.toBeInTheDocument();
  });

  it("surfaces attachment load failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/attachments/stats")) {
          return Promise.resolve(Response.json(STATS));
        }
        return Promise.resolve(Response.json({ error: "boom" }, { status: 500 }));
      }),
    );

    const view = renderView(newClient());

    expect(await view.findByText("Failed to load attachments.")).toBeInTheDocument();
  });
});
