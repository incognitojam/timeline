import { fireEvent, render, waitFor, within } from "@solidjs/testing-library";
import { createStore } from "solid-js/store";
import type { ParentProps } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceFreshness } from "@shared/source-freshness";
import type { InboxSourceInfo, InboxSourcesResponse, Job, SchedulerSourceStatus, ServiceStatus, SyncHistoryEntry, SyncSourceInfo } from "../lib/api";
import SyncView from "./SyncView";

const testState = vi.hoisted(() => ({
  historyEntries: [] as SyncHistoryEntry[],
  inboxSources: [] as InboxSourceInfo[],
  inboxNotices: {} as Partial<InboxSourcesResponse>,
  statusQuery: {} as unknown,
  syncSources: [] as SyncSourceInfo[],
  syncSourcesQuery: null as unknown,
  triggerSync: vi.fn(),
  waitForJob: vi.fn(),
}));

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, waitForJob: testState.waitForJob };
});

vi.mock("@solidjs/router", () => ({
  useSearchParams: () => createStore({}),
  A: (props: ParentProps<{ href: string; class?: string; style?: string; "aria-label"?: string }>) => (
    <a href={props.href} class={props.class} style={props.style} aria-label={props["aria-label"]}>
      {props.children}
    </a>
  ),
}));

vi.mock("../lib/queries", () => ({
  useServiceStatus: () => testState.statusQuery,
  useSyncHistory: () => loadedQuery({ entries: testState.historyEntries, count: testState.historyEntries.length }),
  useInboxSources: () => loadedQuery({
    imported: true,
    ignoredTomlSections: false,
    reloadError: null,
    basePath: "/tmp/inbox",
    archivePath: null,
    watchEnabled: true,
    parsers: [{ name: "google-takeout", label: "Google Takeout", account: "detected", accountFormat: false, defaultPatterns: ["*.zip"], tokenEligible: false }],
    sources: testState.inboxSources,
    ...testState.inboxNotices,
  }),
  useSyncSources: () => testState.syncSourcesQuery ?? loadedQuery({ sources: testState.syncSources }),
  useTriggerSyncSource: () => ({ mutateAsync: testState.triggerSync }),
  useUploadInboxFile: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("./SourceIcon", () => ({
  default: () => <span>icon</span>,
}));

function inboxSource(overrides?: Partial<InboxSourceInfo>): InboxSourceInfo {
  return {
    name: "takeout",
    type: "local",
    local: "takeout",
    remote: null,
    parser: "google-takeout",
    account: null,
    patterns: ["*.zip"],
    enabled: true,
    folder: "/tmp/inbox/takeout",
    updatedAt: "2026-12-01T00:00:00.000Z",
    sourceAccount: null,
    accountLocked: false,
    ...overrides,
  };
}

function loadedQuery<T>(data: T) {
  return {
    data,
    error: null,
    isError: false,
    isFetching: false,
    isLoading: false,
    isPending: false,
    refetch: vi.fn(),
  };
}

function source(overrides?: Partial<SchedulerSourceStatus>): SchedulerSourceStatus {
  return {
    source: "backup",
    description: "Backup timeline database",
    enabled: true,
    isRunning: false,
    intervalMs: 1_800_000,
    lastRun: null,
    nextRunAt: null,
    live: null,
    ...overrides,
  };
}

function syncSource(overrides?: Partial<SyncSourceInfo>): SyncSourceInfo {
  return {
    secrets: [],
    name: "backup",
    description: "Backup timeline database",
    configured: true,
    enabled: true,
    interval: null,
    effectiveInterval: "30m",
    effectiveIntervalMs: 1_800_000,
    defaultInterval: "30m",
    settings: {},
    settingsSchema: [],
    ...overrides,
  };
}

function job(status: "queued" | "running"): Job {
  return {
    id: 42,
    kind: "sync",
    source: "backup",
    payload: {},
    dedupeKey: "sync:backup",
    status,
    priority: 0,
    attempt: 0,
    maxAttempts: 3,
    enqueuedAt: "2026-07-10 12:00:00",
    notBefore: "2026-07-10 12:00:00",
    startedAt: status === "running" ? "2026-07-10 12:01:00" : null,
    finishedAt: null,
    workerId: status === "running" ? "worker-1" : null,
    workerLeaseUntil: null,
    result: null,
    error: null,
    trigger: "manual",
  };
}

function completedJob(sourceName: string, id: number, eventsAdded: number): Job {
  return {
    ...job("running"),
    id,
    source: sourceName,
    dedupeKey: `sync:${sourceName}`,
    status: "succeeded",
    finishedAt: "2026-07-10 12:02:00",
    result: { eventsAdded },
  };
}

function historyEntry(sourceName: string, id: number): SyncHistoryEntry {
  return {
    id,
    job_id: id,
    source: sourceName,
    started_at: "2026-07-10 12:00:00",
    finished_at: "2026-07-10 12:01:00",
    success: 1,
    skipped: 0,
    repeat_count: 1,
    events_added: 1,
    events_updated: 0,
    error: null,
    duration_ms: 60_000,
    metadata: null,
  };
}

function status(
  sourceStatuses: SchedulerSourceStatus[],
  queue: Job[] = [],
  freshness: SourceFreshness[] = [],
): ServiceStatus {
  return {
    service: {
      uptime: 60,
      startedAt: "2026-07-10T12:00:00Z",
      version: null,
    },
    scheduler: { enabled: true, sources: sourceStatuses },
    inbox: { enabled: true, watchedDirs: [], sources: [] },
    queue,
    freshness,
  };
}

function renderWith(sourceStatus: SchedulerSourceStatus | SchedulerSourceStatus[], queue: Job[] = []) {
  const sourceStatuses = Array.isArray(sourceStatus) ? sourceStatus : [sourceStatus];
  testState.statusQuery = loadedQuery(status(sourceStatuses, queue));
  return render(() => <SyncView />);
}

describe("SyncView source actions", () => {
  beforeEach(() => {
    testState.historyEntries = [];
    testState.inboxSources = [];
    testState.inboxNotices = {};
    testState.syncSources = [syncSource()];
    testState.triggerSync.mockReset();
    testState.waitForJob.mockReset();
  });

  it("allows an existing queued job to be manually prioritized", async () => {
    testState.triggerSync.mockResolvedValue({
      success: true,
      jobId: 42,
      deduped: true,
      message: "Sync already queued (job #42)",
    });
    testState.waitForJob.mockReturnValue(new Promise(() => {}));
    const { getAllByText, getByRole, getByText, queryByText } = renderWith(source(), [job("queued")]);

    const button = getByRole("button", { name: "Queued" });
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("title", "Prioritize this queued sync");
    expect(getByRole("link", { name: "View Backup sync details" })).toHaveAttribute(
      "href",
      "/sync/backup",
    );
    expect(queryByText("Sync queued")).not.toBeInTheDocument();

    fireEvent.click(button);
    expect(testState.triggerSync).toHaveBeenCalledWith("backup");
    await waitFor(() => {
      expect(getByRole("button", { name: "Queued" })).toBeDisabled();
      expect(getByRole("button", { name: "Queued" })).toHaveAttribute(
        "title",
        "A sync run is already queued for this source",
      );
      expect(getByText("Sync already queued (job #42)")).toBeInTheDocument();
    });
    fireEvent.click(getByRole("button", { name: "Activity" }));
    expect(getAllByText("#42")).toHaveLength(1);
  });

  it("labels a running job without duplicating the running status", () => {
    const runningSource = source({
      isRunning: true,
      lastRun: {
        time: "2026-07-10T12:01:00Z",
        success: false,
        skipped: false,
        skipReason: null,
        interrupted: false,
        isRunning: true,
        eventsAdded: 0,
        eventsUpdated: 0,
        error: null,
        durationMs: 0,
      },
    });
    const { getByRole, queryByText } = renderWith(runningSource, [job("running")]);

    expect(getByRole("button", { name: "Running…" })).toBeDisabled();
    expect(queryByText("Running")).not.toBeInTheDocument();
    expect(queryByText("Sync running")).not.toBeInTheDocument();
  });

  it("says why the last run was deferred", () => {
    const lastRun = {
      time: "2026-07-10T12:01:00Z", success: true, skipped: true, skipReason: "Network is metered (expensive)",
      interrupted: false, isRunning: false, eventsAdded: 0, eventsUpdated: 0, error: null, durationMs: 0,
    };
    const { getByText } = renderWith(source({ lastRun }));

    expect(getByText(/^Deferred/)).toHaveTextContent("Deferred: Network is metered (expensive)");
  });

  it("says an interrupted run was interrupted, not failed", () => {
    const lastRun = {
      time: "2026-07-10T12:01:00Z", success: false, skipped: false, skipReason: null,
      interrupted: true, isRunning: false, eventsAdded: 0, eventsUpdated: 0, error: "The operation was aborted.", durationMs: 0,
    };
    const { getByText, queryByText } = renderWith(source({ lastRun }));

    expect(getByText("Interrupted")).toHaveClass("text-yellow-800");
    expect(queryByText(/Failed|aborted/)).toBeNull();
  });

  it("explains that a disabled source cannot be synced", () => {
    const { getByRole } = renderWith(source({ enabled: false }));

    expect(getByRole("button", { name: "Disabled" })).toBeDisabled();
  });

  it("shows Queueing only while the trigger request is in flight", async () => {
    testState.triggerSync.mockReturnValue(new Promise(() => {}));
    const { getByRole } = renderWith(source());

    const button = getByRole("button", { name: "Sync now" });
    expect(button).toBeEnabled();
    fireEvent.click(button);

    expect(getByRole("button", { name: "Queueing…" })).toBeDisabled();
  });

  it("explains a manual phone deferral", async () => {
    testState.triggerSync.mockResolvedValue({ success: true, jobId: 42, deduped: false, message: "Sync queued" });
    testState.waitForJob.mockResolvedValue({
      ...completedJob("google-messages", 42, 0), result: { skipped: true, metadata: { skipReason: "Phone not responding" } },
    });
    const { getByRole, findByText } = renderWith(source({ source: "google-messages" }));
    fireEvent.click(getByRole("button", { name: "Sync now" }));
    expect(await findByText("Phone not responding")).toBeInTheDocument();
  });

  it("keeps completion messages for concurrent sources", async () => {
    testState.syncSources = [syncSource(), syncSource({ name: "archive" })];
    testState.triggerSync.mockImplementation(async (sourceName: string) => ({
      success: true,
      jobId: sourceName === "backup" ? 42 : 43,
      deduped: false,
      message: "Sync queued",
    }));
    testState.waitForJob.mockImplementation(async (id: number) => (
      id === 42 ? completedJob("backup", 42, 2) : completedJob("archive", 43, 3)
    ));
    const { getAllByRole, getByText } = renderWith([
      source(),
      source({ source: "archive", description: "Archive data" }),
    ]);

    for (const button of getAllByRole("button", { name: "Sync now" })) {
      fireEvent.click(button);
    }

    await waitFor(() => {
      expect(getByText("Sync completed: +2 events")).toBeInTheDocument();
      expect(getByText("Sync completed: +3 events")).toBeInTheDocument();
    });
  });

  it("uses polled job updates to show a running action", async () => {
    testState.triggerSync.mockResolvedValue({
      success: true,
      jobId: 42,
      deduped: false,
      message: "Sync queued",
    });
    testState.waitForJob.mockImplementation(
      async (_id: number, options?: { onUpdate?: (job: Job) => void }) => {
        options?.onUpdate?.(job("running"));
        return new Promise<Job>(() => {});
      },
    );
    const { getByRole } = renderWith(source());

    fireEvent.click(getByRole("button", { name: "Sync now" }));

    await waitFor(() => expect(getByRole("button", { name: "Running…" })).toBeDisabled());
  });

  it("links history only for configured sync sources", () => {
    testState.historyEntries = [historyEntry("backup", 1), historyEntry("google-takeout", 2)];
    const { getByRole, queryByRole } = renderWith(source());
    fireEvent.click(getByRole("button", { name: "Activity" }));
    expect(getByRole("link", { name: "View Backup sync details" })).toHaveAttribute("href", "/sync/backup");
    expect(queryByRole("link", { name: "View Google Takeout sync details" })).not.toBeInTheDocument();
    expect(within(getByRole("list", { name: "Recent activity" })).getByText("Google Takeout")).toBeInTheDocument();
  });

  it("distinguishes optional new permissions from a broken connection", () => {
    testState.syncSources = [syncSource({
      name: "google-health", authStatus: "connected",
      connection: { webConnected: false, newPermissions: true, workoutRoutes: false },
    })];
    const { getByText, queryByText } = renderWith(source({ source: "google-health" }));
    expect(getByText("New permissions available")).toBeInTheDocument();
    expect(queryByText("Re-auth required")).not.toBeInTheDocument();
  });

  it("shows a live source's connection on its row", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    testState.syncSources = [syncSource({ name: "google-messages" })];
    const { getByText } = renderWith([
      source({ source: "google-messages", live: { state: "live", since: minutesAgo(30), lastPushAt: minutesAgo(5) } }),
    ]);
    expect(getByText("Live updates: live, last push 5m ago")).toBeInTheDocument();
  });

  it("shows nothing about live updates for a polled source", () => {
    const { queryByText } = renderWith(source());
    expect(queryByText(/Live updates/)).not.toBeInTheDocument();
  });

  it("shows proper names for built-in upload parsers", () => {
    testState.inboxSources = [inboxSource({ name: "google-takeout", parser: "google-takeout" })];

    const { getByRole } = renderWith(source());
    expect(getByRole("link", { name: /Google Takeout/ })).toHaveTextContent("Google Takeout");
  });

  it("lists inbox sources linking to their pages, and offers only enabled ones for upload", () => {
    testState.inboxSources = [
      inboxSource({ name: "takeout", parser: "google-takeout", account: "alex@example.com" }),
      inboxSource({ name: "old-takeout", parser: "google-takeout", enabled: false }),
    ];
    const { getByRole } = renderWith(source());
    const list = getByRole("list", { name: "Sources" });

    expect(within(list).getByRole("link", { name: "takeout, Google Takeout" })).toHaveAttribute("href", "/sync/inbox/takeout");
    expect(within(list).getByRole("link", { name: "old-takeout, Google Takeout, off" })).toHaveAttribute("href", "/sync/inbox/old-takeout");
    expect(within(list).getByRole("button", { name: "Import takeout" })).toBeEnabled();
    expect(within(list).queryByRole("button", { name: "Import old-takeout" })).not.toBeInTheDocument();
    fireEvent.input(getByRole("searchbox"), { target: { value: "Alex" } });
    expect(within(list).getAllByRole("link")).toHaveLength(1);
    fireEvent.click(getByRole("button", { name: "Add source" }));
    expect(getByRole("link", { name: "Add watched folder" })).toHaveAttribute("href", "/sync/inbox/new");
  });

  it("offers setup without exposing an upload form when no inbox is enabled", () => {
    const { getByRole, queryByText, queryByRole } = renderWith(source());
    expect(getByRole("button", { name: "Add source" })).toBeEnabled();
    expect(queryByRole("button", { name: /^Import / })).not.toBeInTheDocument();
    expect(queryByText(/config\.toml to enable/)).not.toBeInTheDocument();
  });

  it("says when config.toml's sections are ignored, when sources can't be edited yet, and when a change wasn't applied", () => {
    testState.inboxNotices = { ignoredTomlSections: true, reloadError: "path is not a directory" };
    const first = renderWith(source());
    expect(first.getByText(/were\s+copied here and are now ignored/)).toBeInTheDocument();
    expect(first.getByRole("alert")).toHaveTextContent("path is not a directory");
    first.unmount();

    testState.inboxNotices = { imported: false };
    const second = renderWith(source());
    expect(second.getByText(/can't be edited here yet/)).toBeInTheDocument();
    fireEvent.click(second.getByRole("button", { name: "Add source" }));
    expect(second.queryByRole("link", { name: "Add watched folder" })).not.toBeInTheDocument();
  });
});

describe("SyncView sources not set up", () => {
  beforeEach(() => {
    testState.syncSourcesQuery = null;
    testState.historyEntries = [];
    testState.inboxSources = [];
    testState.inboxNotices = {};
  });

  it("lists registered sources without settings apart from the configured ones", () => {
    testState.syncSources = [
      syncSource(),
      syncSource({
        name: "discord-dms",
        description: "Sync new Discord DMs between full syncs",
        configured: false,
        enabled: false,
      }),
    ];
    const { getByRole, getByText } = renderWith(source());

    expect(getByText("1 source")).toBeInTheDocument();
    fireEvent.click(getByRole("button", { name: "Add source" }));
    const notSetUp = getByRole("list", { name: /Not set up/ });
    const link = within(notSetUp).getByRole("link", { name: /Discord DMs/ });
    expect(link).toHaveAttribute("href", "/sync/discord-dms?tab=settings");
    expect(link).toHaveTextContent("Sync new Discord DMs between full syncs");
    expect(within(notSetUp).queryByText("Backup")).not.toBeInTheDocument();
    expect(within(notSetUp).queryByText("No runs yet")).not.toBeInTheDocument();
  });

  it("offers a retry when the source list fails to load", () => {
    testState.syncSourcesQuery = { ...loadedQuery(undefined), isError: true };
    const { getByRole, getByText } = renderWith(source());

    fireEvent.click(getByRole("button", { name: "Add source" }));
    expect(getByText(/Couldn't load the sources that are not set up/)).toBeInTheDocument();
    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect((testState.syncSourcesQuery as { refetch: () => void }).refetch).toHaveBeenCalled();
  });

  it("omits the section when every source has settings", () => {
    testState.syncSources = [syncSource()];
    const { queryByRole, getByRole } = renderWith(source());
    fireEvent.click(getByRole("button", { name: "Add source" }));

    expect(queryByRole("list", { name: /Not set up/ })).not.toBeInTheDocument();
  });
});

describe("SyncView quiet sources", () => {
  beforeEach(() => {
    testState.historyEntries = [];
    testState.inboxSources = [];
    testState.inboxNotices = {};
    testState.syncSources = [syncSource({ name: "spotify" })];
  });

  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  it("flags a quiet sync source on its row and a quiet import in the banner", () => {
    testState.statusQuery = loadedQuery(
      status([source({ source: "spotify", description: "Spotify listening history" })], [], [
        { source: "spotify", status: "quiet", newestAt: daysAgo(9), feed: "sync", quietDays: 9, usualGapDays: 1 },
        { source: "phone", status: "quiet", newestAt: daysAgo(82), feed: "imports", quietDays: 82, usualGapDays: 29 },
        { source: "facebook", status: "unchecked", newestAt: daysAgo(400), reason: "one-off" },
      ]),
    );
    const { getByText, queryByText } = render(() => <SyncView />);

    expect(getByText("Quiet: newest event")).toBeInTheDocument();
    expect(getByText("9d ago")).toBeInTheDocument();
    expect(getByText("1d").parentElement).toHaveTextContent("Usually at most 1d without new events");
    // Spotify's warning stays on its row; only the source without one is listed above.
    expect(getByText("Quiet sources")).toBeInTheDocument();
    expect(getByText("quiet 82d, usually at most 29d without new events")).toBeInTheDocument();
    expect(queryByText("Facebook")).not.toBeInTheDocument();
  });

  it("shows a healthy source's newest event without a warning", () => {
    testState.statusQuery = loadedQuery(
      status([source({ source: "spotify", description: "Spotify listening history" })], [], [
        { source: "spotify", status: "ok", newestAt: daysAgo(0.1), feed: "sync", quietDays: 0, usualGapDays: 1 },
      ]),
    );
    const { getByText, queryByText } = render(() => <SyncView />);

    expect(getByText("Newest event")).toBeInTheDocument();
    expect(getByText("2h ago")).toBeInTheDocument();
    expect(queryByText("Quiet sources")).not.toBeInTheDocument();
    expect(queryByText(/Quiet:/)).not.toBeInTheDocument();
  });
});
