import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { fetchClaudeProjects, fetchDayEvents } from "../../lib/api";
import { clearHiddenSources, toggleHiddenSource } from "../../lib/hiddenSourcesStore";
import type { TimelineEvent } from "../../lib/types";
import { selectedClaudeProjects, setActivityView, toggleClaudeProject } from "./aiActivity";
import DayTimeline from "./DayTimeline";
import SourceFilterButton from "./SourceFilterButton";

vi.mock("@solidjs/router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("../../lib/api")>(),
  fetchDayEvents: vi.fn(),
  fetchDayHealth: vi.fn(() => new Promise(() => {})),
  fetchClaudeProjects: vi.fn(),
}));

afterEach(() => {
  clearHiddenSources();
  setActivityView("t3code", "all");
  setActivityView("claude", "all");
  for (const id of selectedClaudeProjects()) toggleClaudeProject(id);
  vi.clearAllMocks();
});

it("lets a hidden agent go straight to projects and limits Claude to the selected projects", async () => {
  const date = "2026-07-07";
  const timestamp = date + "T12:00:00Z";
  const message = (id: number, title: string, source: string, extra: Partial<TimelineEvent>): TimelineEvent => ({
    id, source, source_id: String(id), source_account: "account", type: source + ":message:user", timestamp,
    title, content: "private prompt", conversation_id: String(id), raw_data: "{}", tags: null, people: null,
    end_timestamp: null, duration_ms: null, latitude: null, longitude: null, location_name: null, imported_at: timestamp,
    import_batch: null, ...extra,
  });
  const events = [
    message(1, "Build a calendar", "t3code", { ai_project: "Orchard", t3_project_icon: { kind: "emoji", emoji: "🌱" } }),
    message(2, "Review changes", "t3code", { ai_project: "Orchard", ai_child: true }),
    message(3, "Cover ideas", "claude", { ai_project: "Book", claude_project_id: "one" }),
    message(4, "Draft chapter", "claude", { ai_project: "Notes", claude_project_id: "two" }),
    message(5, "Personal chat", "claude", {}),
  ];
  vi.mocked(fetchDayEvents).mockResolvedValue({
    date, centerTimestamp: timestamp, events,
    summary: { totalEvents: events.length, bySource: [{source: "claude", count: 3}, {source: "t3code", count: 2}],
      byType: [], timeRange: { earliest: timestamp, latest: timestamp } },
  });
  vi.mocked(fetchClaudeProjects).mockResolvedValue({ projects: [{ id: "one", name: "Book" }, { id: "two", name: "Notes" }] });
  clearHiddenSources();
  toggleHiddenSource("t3code");
  toggleHiddenSource("claude");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const [highlight, setHighlight] = createSignal<number>();
  const open = vi.fn();
  const view = render(() => (
    <QueryClientProvider client={client}>
      <DayTimeline date={date} onOpenDatePicker={() => {}} highlightEventId={highlight()} onOpenInWorkspace={open} />
    </QueryClientProvider>
  ));
  expect(await view.findByText("No events for this day")).toBeInTheDocument();
  fireEvent.click(view.getByRole("button", { name: /Filter sources/ }));
  fireEvent.click(view.getByRole("menuitem", { name: "AI activity" }));
  const agent = await screen.findByRole("combobox", { name: "T3 Code" });
  expect(agent).toHaveValue("hidden");
  fireEvent.change(agent, { target: { value: "projects" } });
  expect(view.container.textContent).toContain("2 threads · 2 messages");
  expect(view.container.innerHTML).not.toMatch(/Build a calendar|Review changes|private prompt/);
  fireEvent.change(agent, { target: { value: "top" } });
  expect(view.getByText("🌱")).toBeVisible();
  expect(view.container.textContent).toContain("Build a calendar");
  expect(view.container.innerHTML).not.toContain("Review changes");
  expect(fetchClaudeProjects).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("combobox", { name: "Claude" }), { target: { value: "projects" } });
  const project = await screen.findByRole("checkbox", { name: "Book" });
  expect(view.container.textContent).not.toContain("Book");
  fireEvent.click(project);
  expect(view.container.textContent).toContain("Book");
  expect(view.container.innerHTML).not.toMatch(/Cover ideas|Draft chapter|Notes|Personal chat/);
  expect(localStorage.getItem("timeline:aiActivity")).not.toMatch(/Book|Notes/);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  toggleHiddenSource("claude");
  expect(view.container.textContent).not.toContain("Book");
  fireEvent.click(view.getByRole("button", { name: /Filter sources/ }));
  fireEvent.click(view.getByRole("menuitem", { name: "Unhide all sources" }));
  expect(view.container.textContent).toContain("Book");
  expect(view.getByRole("button", { name: "Filter sources" })).toHaveAttribute("aria-description", "AI activity filtered");
  expect(view.container.innerHTML).not.toMatch(/Personal chat|Review changes/);
  setHighlight(5);
  expect(view.container.innerHTML).not.toContain("Personal chat");
  fireEvent.click(view.getByRole("button", { name: "Open linked thread" }));
  expect(open).toHaveBeenCalledWith(events[4]);
  setHighlight(undefined);
  expect(view.queryByText("Open linked thread")).toBeNull();
  expect(fetchDayEvents).toHaveBeenCalledOnce();
});

it("keeps the project selection restricted on a failed load and allows retry", async () => {
  vi.mocked(fetchClaudeProjects).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ projects: [] });
  setActivityView("claude", "projects");
  const view = render(() => <SourceFilterButton bySource={[]} />);
  fireEvent.click(view.getByRole("button", { name: /Filter sources/ }));
  fireEvent.click(view.getByRole("menuitem", { name: "AI activity" }));
  fireEvent.click(await screen.findByText("Retry"));
  expect(await screen.findByText("No Claude projects imported.")).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Claude" })).toHaveValue("projects");
});
