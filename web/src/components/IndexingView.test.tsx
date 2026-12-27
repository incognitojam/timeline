import type { IndexingStatus } from "@shared/indexing";
import { MemoryRouter, Route } from "@solidjs/router";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, expect, it, vi } from "vitest";
import IndexingView from "./IndexingView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const status: IndexingStatus = {
  embeddings: { state: "power", lastRun: null },
  descriptions: { state: "off", lastRun: null },
  indexImages: true, windowSource: "discord", msPerDescription: 3000,
  totals: { texts: 20, windows: 2, indexed: 9, missing: 1, failed: 0 },
  imageProgress: { indexed: 8, remaining: 1, missing: 1, failed: 0 },
  windowProgress: { pending: 34, caughtUp: false },
  checked: 3, changed: 1, remaining: 0, imagesRemaining: 1,
};

function mount(data: IndexingStatus, statsPending = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/status/indexing")) return Response.json(data);
    if (url.includes("description-history")) return Response.json({}, { status: 500 });
    if (statsPending) return new Promise<Response>(() => {});
    return Response.json({
      total: 100, distinctHashes: 82, byStatus: { stored: 97, pending: 3 }, bySource: [],
      describedHashes: 60, needingDescription: 20, descriptionEligibleHashes: 80,
      byModel: [{ model: "example/vision", count: 60 }],
    });
  });
  vi.stubGlobal("fetch", fetch);
  return render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter><Route path="/" component={IndexingView} /></MemoryRouter>
    </QueryClientProvider>
  ));
}

it("keeps search progress visible while storage is loading and links to the existing settings", async () => {
  const view = mount(status, true);
  expect(await view.findByText("2 windows indexed")).toBeInTheDocument();
  expect(view.getByText(/34 pending conversations/)).toBeInTheDocument();
  expect(view.getByText("80% indexed")).toBeInTheDocument();
  expect(view.getByRole("link", { name: /Waiting for power/ })).toHaveAttribute("href", "/sync/embeddings?tab=settings");
  expect(view.getByText("Loading attachment counts…")).toBeInTheDocument();
  fireEvent.click(view.getByRole("button", { name: "History and estimated time" }));
  expect(await view.findByText("Could not load description history.")).toBeInTheDocument();
  expect(view.queryByText("No batch speed recorded.")).not.toBeInTheDocument();
});

it("keeps counts and processing time visible even if the optional history fails", async () => {
  const view = mount({ ...status, totals: null, windowSource: null, imageProgress: null, windowProgress: null });
  expect(await view.findByText("Pilot off")).toBeInTheDocument();
  expect(view.getByText("Index totals unavailable")).toBeInTheDocument();
  expect(view.getByText("1 waiting at last check")).toBeInTheDocument();
  expect(view.queryByText("0% indexed")).not.toBeInTheDocument();
  expect(await view.findByText("60 described")).toBeInTheDocument();
  expect(view.queryByText("Description backlog")).not.toBeInTheDocument();
  fireEvent.click(view.getByRole("button", { name: "History and estimated time" }));
  expect(await view.findByText("Could not load description history.")).toBeInTheDocument();
  expect(view.getByText("1m")).toBeInTheDocument();
  expect(view.getByText("example/vision")).toBeInTheDocument();
  expect(view.getByRole("link", { name: /Off/ })).toHaveAttribute("href", "/sync/attachment-descriptions?tab=settings");
});
