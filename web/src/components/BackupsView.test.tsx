import type { BackupStatus } from "@shared/backup-status";
import { MemoryRouter, Route } from "@solidjs/router";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, expect, it, vi } from "vitest";
import BackupsView from "./BackupsView";

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

const status: BackupStatus = {
  mediaR2Enabled: true,
  jobs: [
    { source: "backup", state: "overdue", interval: "1d", keepCount: 14,
      lastSuccess: { at: "2025-01-10T03:00:00Z", sizeBytes: 18 * 1024 ** 3 } },
    { source: "backup-app-state", state: "unconfigured", interval: null, keepCount: null, lastSuccess: null },
    { source: "backup-offsite", state: "recent", interval: "6h", keepCount: 28,
      lastSuccess: { at: "2025-01-15T09:15:00Z", sizeBytes: null } },
    { source: "backup-history", state: "pending", interval: "1d", keepCount: null, lastSuccess: null },
  ],
};

function mount() {
  const client = new QueryClient();
  const fetch = vi.fn(async () => Response.json(status));
  vi.stubGlobal("fetch", fetch);
  const view = render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Route path="/" component={BackupsView} />
      </MemoryRouter>
    </QueryClientProvider>
  ));
  return { ...view, client, fetch };
}

it("separates history, app state and media and links each job to its setup or history", async () => {
  const view = mount();
  const history = await view.findByRole("link", { name: /Timeline history.*Overdue/ });
  expect(history).toHaveAttribute("href", "/sync/backup");
  expect(history).toHaveTextContent("18.0 GB");
  expect(history).toHaveTextContent("Daily · Keep 14 copies");
  expect(history.querySelector("time")).toHaveAttribute("datetime", "2025-01-10T03:00:00Z");
  expect(view.getByRole("link", { name: /App state · Folder Not set up/ })).toHaveAttribute("href", "/sync/backup-app-state?tab=settings");
  const offsite = view.getByRole("link", { name: /App state · R2 Recent/ });
  expect(offsite).toHaveAttribute("href", "/sync/backup-offsite");
  expect(offsite).toHaveTextContent("Every 6h · Keep 28 copies");
  expect(offsite).not.toHaveTextContent(/MB|GB/);
  const historyR2 = view.getByRole("link", { name: /Timeline history · R2 No success logged/ });
  expect(historyR2).toHaveAttribute("href", "/sync/backup-history");
  expect(historyR2).toHaveTextContent("Daily · Keep 7 daily, 4 weekly and 3 monthly");
  expect(view.getByText("Encrypted R2 uploads are on")).toBeVisible();
});

it("replaces stale results with a retry on failure, without exposing the response", async () => {
  const view = mount();
  await view.findByText("Recent");
  onlineManager.setOnline(false);
  view.fetch.mockResolvedValueOnce(Response.json({ error: "private detail" }, { status: 500 }));
  await view.client.invalidateQueries();
  expect(await view.findByRole("alert")).not.toHaveTextContent("private detail");
  expect(view.queryByText("Recent")).toBeNull();
  view.fetch.mockResolvedValueOnce(Response.json({ ...status, mediaR2Enabled: false }));
  fireEvent.click(view.getByText("Try again"));
  expect(await view.findByText("Encrypted R2 uploads are off")).toBeVisible();
  expect(view.queryByRole("alert")).toBeNull();
});

it("distinguishes host switches from per-job settings and keeps the previous copy visible", async () => {
  const view = mount();
  await view.findByText("Recent");
  const link = view.getByRole("link", { name: /Timeline history · Folder/ });
  link.focus();
  view.fetch.mockResolvedValueOnce(Response.json({
    ...status,
    jobs: status.jobs.map((job, i) => ({
      ...job,
      state: ["scheduler-off", "invalid", "r2-off", "disabled"][i],
      interval: null,
      keepCount: null,
    })),
  }));
  await view.client.invalidateQueries();
  expect(await view.findByText(/Enable \[backup.r2\]/)).toBeVisible();
  expect(link).toHaveFocus();
  expect(view.getByRole("link", { name: /Scheduler off/ })).toHaveTextContent("18.0 GB");
  expect(view.getByRole("link", { name: /Check settings/ })).toHaveAttribute("href", "/sync/backup-app-state?tab=settings");
  expect(view.queryByText(/Keep 14/)).toBeNull();
});
