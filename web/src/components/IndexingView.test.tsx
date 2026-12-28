import type { IndexingStatus } from "@shared/indexing";
import { MemoryRouter, Route } from "@solidjs/router";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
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

interface Failures { missing: number; failed: number }

function mount(data: IndexingStatus, statsPending = false, failures: Failures = { missing: 0, failed: 0 }, retry?: () => Promise<Response>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/status/indexing")) return Response.json(data);
    if (url.includes("description-history")) return Response.json({}, { status: 500 });
    if (url.endsWith("/description-failures/retry") && retry) {
      const response = await retry();
      if (response.ok) failures = { missing: 0, failed: 0 };
      return response;
    }
    if (statsPending) return new Promise<Response>(() => {});
    return Response.json({
      total: 100, distinctHashes: 82, byStatus: { stored: 97, pending: 3 }, bySource: [],
      describedHashes: 60, needingDescription: 20 - failures.missing - failures.failed, descriptionEligibleHashes: 80,
      descriptionFailures: failures,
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

it("shows why images could not be described and puts them back in the queue", async () => {
  const response = Promise.withResolvers<Response>();
  const view = mount(status, false, { missing: 3, failed: 5 }, () => response.promise);
  expect(await view.findByText("12 waiting")).toBeInTheDocument();
  expect(view.getByText("3 missing files")).toBeInTheDocument();
  expect(view.getByText("5 other failures")).toBeInTheDocument();
  expect(view.getByText("Some files are missing, and the model couldn’t describe the other images. Timeline will try them again later.")).toBeInTheDocument();
  // Only waiting images count towards the time left: 12 at 3 seconds each.
  const history = view.getByRole("button", { name: "History and estimated time" });
  fireEvent.click(history);
  expect(view.getByText("36s")).toBeInTheDocument();
  fireEvent.click(history);

  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(view.getByRole("button", { name: "Retrying…" })).toBeDisabled());
  response.resolve(Response.json({ ok: true }));
  expect(await view.findByText("20 waiting")).toBeInTheDocument();
  expect(await view.findByRole("status")).toHaveTextContent("The skipped images are back in the queue.");
  expect(view.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});

it("keeps the failed images and the retry action when a retry fails", async () => {
  const view = mount(status, false, { missing: 0, failed: 20 }, async () => Response.json({ error: "busy" }, { status: 500 }));
  expect(await view.findByText("20 failures")).toBeInTheDocument();
  const history = view.getByRole("button", { name: "History and estimated time" });
  fireEvent.click(history);
  expect(view.getByText("No images waiting.")).toBeInTheDocument();
  fireEvent.click(history);
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  expect(await view.findByText("Couldn’t retry these images.")).toBeInTheDocument();
  expect(view.getByRole("button", { name: "Retry" })).toBeEnabled();
});
