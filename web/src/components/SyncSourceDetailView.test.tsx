import { fireEvent, render, waitFor, within } from "@solidjs/testing-library";
import type { ParentProps } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SyncSourceConfigurationError,
  type SyncHistoryEntry,
  type SyncSourceInfo,
  type SyncSourceSecretInfo,
  type SyncSourcesResponse,
} from "../lib/api";
import SyncSourceDetailView from "./SyncSourceDetailView";

const testState = vi.hoisted(() => ({
  tab: "settings" as string | undefined,
  setRouteSource: (_source: string) => {},
  setSyncSourcesData: (_data: SyncSourcesResponse | undefined) => {},
  beforeLeave: undefined as unknown,
  statusQuery: {} as unknown,
  historyQuery: {} as unknown,
  triggerSync: vi.fn(),
  updateConfiguration: vi.fn(),
  saveSecret: vi.fn(),
}));

vi.mock("@solidjs/router", async () => {
  const { createSignal } = await import("solid-js");
  const [routeSource, setRouteSource] = createSignal("backup");
  testState.setRouteSource = setRouteSource;

  return {
    useSearchParams: () => {
      const [tab, setTab] = createSignal(testState.tab);
      return [{ get tab() { return tab(); } }, (params: { tab?: string }) => setTab(params.tab)];
    },
    useParams: () => ({
      get source() {
        return routeSource();
      },
    }),
    useBeforeLeave: (handler: unknown) => {
      testState.beforeLeave = handler;
    },
    A: (props: ParentProps<{ href: string; class?: string; title?: string }>) => (
      <a href={props.href} class={props.class} title={props.title}>
        {props.children}
      </a>
    ),
  };
});

vi.mock("../lib/queries", async () => {
  const { createSignal } = await import("solid-js");
  const [syncSourcesData, setSyncSourcesData] = createSignal<SyncSourcesResponse>();
  testState.setSyncSourcesData = (data) => setSyncSourcesData(data);

  const syncSourcesQuery = {
    get data() {
      return syncSourcesData();
    },
    error: null,
    isError: false,
    isFetching: false,
    isLoading: false,
    isPending: false,
    refetch: vi.fn(),
  };

  return {
    useServiceStatus: () => testState.statusQuery,
    useSyncSources: () => syncSourcesQuery,
    useSyncHistory: () => testState.historyQuery,
    useTriggerSyncSource: () => ({ mutateAsync: testState.triggerSync, isPending: false }),
    useUpdateSyncSourceConfiguration: () => ({ mutateAsync: testState.updateConfiguration }),
    useSyncSourceSecretSaver: () => testState.saveSecret,
    useDiscordServers: () => ({
      isSuccess: true,
      data: { servers: [{ guildId: "1", name: "Trailhead Collective" }, { guildId: "2", name: "Unknown server" }] },
    }),
  };
});

vi.mock("../lib/echarts-theme", () => ({
  useChartTheme: () => ({
    option: (option: unknown) => option,
    palette: () => ["#625690"],
  }),
}));

vi.mock("../ui/echarts", () => ({
  EChartsAutoSize: (props: { option: unknown }) => (
    <div data-testid="queue-depth-chart" data-option={JSON.stringify(props.option)} />
  ),
}));

vi.mock("./SourceIcon", () => ({
  default: () => <span>icon</span>,
}));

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

function backupSource(overrides?: Partial<SyncSourceInfo>): SyncSourceInfo {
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
    settings: { destination: "/tmp/backups", keep_count: 24, compress: true, mode: "full" },
    settingsSchema: [
      { key: "destination", type: "string", label: "Backup directory", description: "Where backups go", required: true },
      { key: "keep_count", type: "number", label: "Backups to retain", integer: true, min: 1, default: 24 },
      { key: "compress", type: "boolean", label: "Compress backups", default: true },
      { key: "mode", type: "select", label: "Backup mode", options: ["full", "incremental"], default: "full" },
    ],
    ...overrides,
  };
}

function elsewhereSource(): SyncSourceInfo {
  return {
    ...backupSource(),
    name: "elsewhere",
    description: "Another sync source",
    settings: { destination: "/tmp/elsewhere", keep_count: 8, compress: false, mode: "incremental" },
  };
}

const MEDIA_SERVER = { destination: "https://media.example.com/library" };

function tokenSecret(overrides?: Partial<SyncSourceSecretInfo>): SyncSourceSecretInfo {
  return {
    name: "EXAMPLE_TOKEN",
    label: "Server token",
    boundTo: "destination",
    source: "store",
    updatedAt: "2026-11-28T12:00:00.000Z",
    origin: "https://media.example.com",
    canSet: true,
    ...overrides,
  };
}

function renderWith(...sources: SyncSourceInfo[]) {
  testState.setSyncSourcesData({ sources });
  return render(() => <SyncSourceDetailView />);
}

function historyEntry(
  id: number,
  finishedAt: string,
  remainingQueueDepth: number,
  overrides?: Partial<SyncHistoryEntry>
): SyncHistoryEntry {
  return {
    id,
    job_id: null,
    source: "attachment-descriptions",
    started_at: finishedAt,
    finished_at: finishedAt,
    success: 1,
    skipped: 0,
    repeat_count: 1,
    events_added: 10,
    events_updated: 0,
    error: null,
    duration_ms: 60_000,
    metadata: JSON.stringify({ remainingQueueDepth }),
    ...overrides,
  };
}

function configurationForm() {
  return within(document.body).getByRole("form", { name: "Source configuration" });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

interface TestBeforeLeaveEvent {
  defaultPrevented: boolean;
  preventDefault: () => void;
  retry: (force: boolean) => void;
}

function beforeLeaveGuard(): (event: TestBeforeLeaveEvent) => void {
  if (typeof testState.beforeLeave !== "function") {
    throw new Error("expected useBeforeLeave to capture a navigation guard");
  }
  return testState.beforeLeave as (event: TestBeforeLeaveEvent) => void;
}

function leaveEvent() {
  const preventDefault = vi.fn();
  const retry = vi.fn();
  return {
    event: { defaultPrevented: false, preventDefault, retry },
    preventDefault,
    retry,
  };
}

describe("SyncSourceDetailView configuration form", () => {
  beforeEach(() => {
    testState.tab = "settings";
    testState.setRouteSource("backup");
    testState.setSyncSourcesData(undefined);
    testState.beforeLeave = undefined;
    testState.statusQuery = { data: undefined, isError: false, refetch: vi.fn() };
    testState.historyQuery = loadedQuery({ entries: [], count: 0 });
    testState.triggerSync.mockReset();
    testState.updateConfiguration.mockReset();
    testState.updateConfiguration.mockResolvedValue(backupSource());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders scheduling and every schema field in exactly one configuration form", () => {
    const { getAllByRole, getByLabelText, getByRole, getByText } = renderWith(backupSource());

    expect(getAllByRole("form", { name: "Source configuration" })).toHaveLength(1);
    expect(getByRole("switch", { name: "Automatic sync" })).toBeChecked();
    expect(getByLabelText("Sync interval")).toHaveValue("");
    expect(getByText("Backup directory")).toBeInTheDocument();
    expect(getByText("Backups to retain")).toBeInTheDocument();
    expect(getByText("Compress backups")).toBeInTheDocument();
    expect(getByText("Backup mode")).toBeInTheDocument();
    expect(getByRole("radiogroup", { name: "Backup mode" })).toBeInTheDocument();
    expect(getByLabelText("Backup directory")).toHaveValue("/tmp/backups");
    expect(getByLabelText("Backups to retain")).toHaveValue("24");
  });

  it("links from T3 sync to the separate project setup", () => {
    testState.setRouteSource("t3code");
    const { getByRole } = renderWith(backupSource({ name: "t3code" }));
    expect(getByRole("link", { name: "Add Timeline projects to T3 Code" })).toHaveAttribute("href", "/settings/integrations/t3");
  });

  it("shows OAuth authentication status only when the API provides it", () => {
    const { getByText, queryByText } = renderWith(backupSource({ authStatus: "needs-reauth" }));

    expect(getByText("Re-auth required")).toBeInTheDocument();
    expect(queryByText("Connected")).not.toBeInTheDocument();
  });

  it("offers new permissions on a connected account and keeps location optional", async () => {
    testState.setRouteSource("google-health");
    const source = backupSource({
      name: "google-health", authStatus: "connected", settings: {}, settingsSchema: [],
      connection: { webConnected: false, newPermissions: true, workoutRoutes: false },
    });
    const { getByText, getByRole, queryByText } = renderWith(source);
    expect(getByText("New permissions available")).toBeInTheDocument();
    expect(getByText(/sync workout summaries only/)).toBeInTheDocument();
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 400 }));
    await fireEvent.click(getByRole("button", { name: "Reauthorize" }));
    await waitFor(() => expect(getByText(/Check the redirect URI/)).toBeInTheDocument());
    expect(request).toHaveBeenCalledWith("/api/sync/sources/google-health/connect",
      expect.objectContaining({ method: "POST", body: "{}" }));
    testState.setSyncSourcesData({ sources: [{ ...source, connection: { webConnected: false, newPermissions: false, workoutRoutes: true } }] });
    expect(queryByText("New permissions available")).not.toBeInTheDocument();
    expect(getByText(/Location granted/)).toBeInTheDocument();
    expect(getByRole("button", { name: "Reconnect" })).toBeEnabled();
  });

  it("does not continue with an unverifiable legacy account without confirmation", async () => {
    testState.setRouteSource("google-health");
    const { getByText, getByRole } = renderWith(backupSource({
      name: "google-health", authStatus: "connected", settings: {}, settingsSchema: [],
      connection: { webConnected: false, newPermissions: true, workoutRoutes: false },
    }));
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 409 }));
    vi.spyOn(window, "confirm").mockReturnValue(false);
    await fireEvent.click(getByRole("button", { name: "Reauthorize" }));
    await waitFor(() => expect(getByText(/Sign-in cancelled/)).toBeInTheDocument());
    expect(request).toHaveBeenCalledTimes(1);
    expect(getByRole("button", { name: "Reauthorize" })).toBeEnabled();
  });

  it("shows the exact redirect URI and requires a client for first setup", () => {
    testState.setRouteSource("google-health");
    const { getByText, getByRole } = renderWith(backupSource({
      name: "google-health", authStatus: "not-configured", settings: {}, settingsSchema: [],
      connection: { webConnected: false, newPermissions: false, workoutRoutes: false },
    }));
    expect(getByText(window.location.origin + "/oauth/callback")).toBeVisible();
    expect(getByRole("button", { name: "Connect with Google" })).toBeDisabled();
  });

  it("stages Use default as override removal on every kind of setting row", async () => {
    const { getByLabelText, getByRole, getByText } = renderWith(backupSource());
    const row = (label: string) => {
      const found = getByText(label).closest(".grid");
      if (!(found instanceof HTMLElement)) throw new Error(`expected the ${label} row`);
      return found;
    };

    for (const label of ["Backups to retain", "Compress backups", "Backup mode"]) {
      fireEvent.click(getByRole("button", { name: `Use default for ${label}` }));
    }

    expect(getByLabelText("Backups to retain")).toHaveValue("24");
    expect(row("Backups to retain")).toHaveTextContent("Using default, 24");
    expect(row("Compress backups")).toHaveTextContent("Using default, On");
    expect(row("Backup mode")).toHaveTextContent("Using default, full");
    expect(testState.updateConfiguration).not.toHaveBeenCalled();
    fireEvent.click(within(configurationForm()).getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(testState.updateConfiguration).toHaveBeenCalledWith({
        source: "backup",
        patch: { settings: { keep_count: null, compress: null, mode: null } },
      });
    });
  });

  it("keeps enabled and interval editable when the source has no settings schema", () => {
    const { getByLabelText, getByRole, queryByText } = renderWith(
      backupSource({ settings: {}, settingsSchema: [] })
    );

    expect(getByRole("switch", { name: "Automatic sync" })).toBeEnabled();
    expect(getByLabelText("Sync interval")).toBeEnabled();
    expect(queryByText("Backup directory")).not.toBeInTheDocument();
  });

  it("displays effective defaults when no override is stored", () => {
    const { getByLabelText, getByRole } = renderWith(backupSource({
      settings: { destination: "/tmp/backups" },
    }));
    const keepCountRow = getByLabelText("Backups to retain").closest(".grid");
    if (!(keepCountRow instanceof HTMLElement)) throw new Error("expected the number setting row");

    expect(getByLabelText("Backups to retain")).toHaveValue("24");
    expect(getByRole("switch", { name: "Compress backups" })).toBeChecked();
    expect(getByRole("radio", { name: "full" })).toBeChecked();
    expect(keepCountRow).toHaveTextContent("Using default, 24");
    expect(within(configurationForm()).getByRole("button", { name: "Use source defaults" })).toBeDisabled();
    expect(testState.updateConfiguration).not.toHaveBeenCalled();
  });

  it("stages source defaults, including over an invalid override, without changing enabled or required values", async () => {
    const { getByLabelText, getByRole } = renderWith(backupSource({
      enabled: false,
      interval: "2h",
      settings: {
        destination: "/mnt/required-backups",
        keep_count: "twelve",
        compress: false,
        mode: "incremental",
      },
    }));
    const form = configurationForm();
    const destinationRow = getByLabelText("Backup directory").closest(".grid");
    if (!(destinationRow instanceof HTMLElement)) throw new Error("expected the required setting row");
    const keepCountRow = getByLabelText("Backups to retain").closest(".grid");
    if (!(keepCountRow instanceof HTMLElement)) throw new Error("expected the number setting row");

    expect(getByLabelText("Backups to retain")).toHaveValue("24");
    expect(keepCountRow).toHaveTextContent("Invalid stored override · Default is 24");

    expect(within(destinationRow).queryByRole("button", { name: /Use default|Remove override/ })).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Use source defaults" }));

    expect(getByRole("switch", { name: "Automatic sync" })).not.toBeChecked();
    expect(getByLabelText("Sync interval")).toHaveValue("");
    expect(getByLabelText("Backup directory")).toHaveValue("/mnt/required-backups");
    expect(getByLabelText("Backups to retain")).toHaveValue("24");
    expect(getByRole("switch", { name: "Compress backups" })).toBeChecked();
    expect(getByRole("radio", { name: "full" })).toBeChecked();
    expect(testState.updateConfiguration).not.toHaveBeenCalled();

    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(testState.updateConfiguration).toHaveBeenCalledWith({
        source: "backup",
        patch: {
          interval: null,
          settings: {
            keep_count: null,
            compress: null,
            mode: null,
          },
        },
      });
    });
  });

  it("stages edits, toggles, and selections before sending one combined minimal PATCH", async () => {
    const { getByLabelText, getByRole } = renderWith(backupSource());
    const form = configurationForm();

    fireEvent.click(getByRole("switch", { name: "Automatic sync" }));
    fireEvent.input(getByLabelText("Sync interval"), { target: { value: " 45m " } });
    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "  /mnt/new-backups  " } });
    fireEvent.click(getByRole("switch", { name: "Compress backups" }));
    fireEvent.click(getByRole("radio", { name: "incremental" }));

    expect(testState.updateConfiguration).not.toHaveBeenCalled();
    expect(within(form).getByRole("button", { name: "Save changes" })).toBeEnabled();

    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(testState.updateConfiguration).toHaveBeenCalledTimes(1);
      expect(testState.updateConfiguration).toHaveBeenCalledWith({
        source: "backup",
        patch: {
          enabled: false,
          interval: "45m",
          settings: {
            destination: "/mnt/new-backups",
            compress: false,
            mode: "incremental",
          },
        },
      });
    });
  });

  it("stages each Discord server's sync and saves only the servers that changed", async () => {
    testState.setRouteSource("discord");
    const { getByRole, queryByRole } = renderWith({
      ...backupSource(),
      name: "discord",
      settingsSchema: [],
      settings: {
        guilds: {
          "1": { name: "Old name", mode: "full", sync: "frequent" },
          "2": { name: "Board Game Night", mode: "full" },
          "3": { name: "Open Source Commons", mode: "sparse", sync: "off" },
        },
      },
    });
    const form = configurationForm();

    expect(getByRole("link", { name: "Discord Servers" })).toHaveAttribute("href", "/sync/discord-servers?tab=settings");
    // The name from synced messages wins over the one in the settings, unless it has none.
    const trailhead = getByRole("radiogroup", { name: "Sync for Trailhead Collective" });
    expect(within(trailhead).getByRole("radio", { name: "Frequent" })).toBeChecked();
    const sparse = getByRole("radiogroup", { name: "Sync for Open Source Commons" });
    expect(within(sparse).queryByRole("radio", { name: "Frequent" })).toBeNull();
    expect(queryByRole("radiogroup", { name: "Sync for Old name" })).toBeNull();

    fireEvent.click(within(getByRole("radiogroup", { name: "Sync for Board Game Night" })).getByRole("radio", { name: "Frequent" }));
    fireEvent.click(within(sparse).getByRole("radio", { name: "Normal" }));
    expect(within(form).getByRole("status")).toHaveTextContent("2 unsaved changes");

    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      expect(testState.updateConfiguration).toHaveBeenCalledWith({
        source: "discord",
        patch: { settings: { guilds: { "2": { sync: "frequent" }, "3": { sync: "normal" } } } },
      });
    });
  });

  it("stages When I post only for Normal servers still showing all conversations", async () => {
    testState.setRouteSource("discord");
    const { getByRole } = renderWith({
      ...backupSource(),
      name: "discord",
      settingsSchema: [],
      settings: {
        guilds: {
          "1": { sync: "frequent" },
          "2": { name: "Board Games" },
          "3": { name: "Books", sync: "normal", timeline: "never" },
          "4": { name: "Art", sync: "off" },
          "5": { name: "Music", sync: "normal" },
        },
      },
    });
    const form = within(configurationForm());
    const shortcut = getByRole("button", { name: "Set Normal servers to “When I post”" });
    const timeline = (name: string) => getByRole("combobox", { name: `Day timeline for ${name}` });
    fireEvent.click(shortcut);
    expect(shortcut).toBeDisabled();
    expect(timeline("Board Games")).toHaveValue("participating");
    expect(timeline("Music")).toHaveValue("participating");
    expect(timeline("Books")).toHaveValue("never");
    expect(timeline("Trailhead Collective")).toHaveValue("all");
    expect(timeline("Art")).toHaveValue("all");
    expect(form.getByRole("status")).toHaveTextContent("2 unsaved changes");
    fireEvent.click(form.getByRole("button", { name: "Discard changes" }));
    expect(timeline("Music")).toHaveValue("all");
    expect(testState.updateConfiguration).not.toHaveBeenCalled();

    fireEvent.change(timeline("Music"), { target: { value: "never" } });
    fireEvent.click(within(getByRole("radiogroup", { name: "Sync for Art" })).getByRole("radio", { name: "Normal" }));
    fireEvent.click(shortcut);
    expect(form.getByRole("status")).toHaveTextContent("3 unsaved changes");
    fireEvent.click(form.getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      expect(testState.updateConfiguration).toHaveBeenCalledWith({
        source: "discord",
        patch: { settings: { guilds: {
          "2": { timeline: "participating" },
          "4": { sync: "normal", timeline: "participating" },
          "5": { timeline: "never" },
        } } },
      });
    });
  });

  it("shows a server's save error on that server's row", async () => {
    testState.setRouteSource("discord");
    testState.updateConfiguration.mockRejectedValue(
      new SyncSourceConfigurationError("A sparse server can't be synced frequently", "settings.guilds.2.sync")
    );
    const { getByRole } = renderWith({
      ...backupSource(),
      name: "discord",
      settingsSchema: [],
      settings: { guilds: { "2": { name: "Board Game Night", mode: "full" } } },
    });
    const group = getByRole("radiogroup", { name: "Sync for Board Game Night" });

    fireEvent.click(within(group).getByRole("radio", { name: "Frequent" }));
    fireEvent.click(within(configurationForm()).getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(group).toHaveAccessibleDescription("A sparse server can't be synced frequently");
    });
    await waitFor(() => expect(within(group).getByRole("radio", { name: "Normal" })).toBeEnabled());
    fireEvent.click(within(group).getByRole("radio", { name: "Normal" }));
    expect(group).not.toHaveAccessibleDescription();
  });

  it("returns to a clean state when a draft is manually restored exactly", () => {
    const { getByLabelText } = renderWith(backupSource());
    const form = configurationForm();
    const destination = getByLabelText("Backup directory");

    fireEvent.input(destination, { target: { value: "/mnt/temporary" } });
    expect(within(form).getByRole("button", { name: "Save changes" })).toBeEnabled();

    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/tmp/backups" } });

    expect(getByLabelText("Backup directory")).toHaveValue("/tmp/backups");
    expect(within(form).getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(within(form).getByRole("button", { name: "Discard changes" })).toBeDisabled();
    expect(testState.updateConfiguration).not.toHaveBeenCalled();
  });

  it("keeps a configuration input focused while typing", () => {
    const { getByLabelText } = renderWith(backupSource());
    const destination = getByLabelText("Backup directory");

    destination.focus();
    fireEvent.input(destination, { target: { value: "/tmp/backups-a" } });

    expect(getByLabelText("Backup directory")).toBe(destination);
    expect(destination).toHaveFocus();
  });

  it("discards the complete draft without saving", () => {
    const { getByLabelText, getByRole, queryByText } = renderWith(backupSource());
    const form = configurationForm();

    fireEvent.input(getByLabelText("Sync interval"), { target: { value: "2h" } });
    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/mnt/discarded" } });
    fireEvent.click(getByRole("switch", { name: "Automatic sync" }));
    fireEvent.click(within(form).getByRole("button", { name: "Discard changes" }));

    expect(getByLabelText("Sync interval")).toHaveValue("");
    expect(getByLabelText("Backup directory")).toHaveValue("/tmp/backups");
    expect(getByRole("switch", { name: "Automatic sync" })).toBeChecked();
    expect(within(form).getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(queryByText(/unsaved changes?/)).not.toBeInTheDocument();
    expect(testState.updateConfiguration).not.toHaveBeenCalled();
  });

  it("reseeds a pristine form from a background refetch", async () => {
    const { getByLabelText, getByRole } = renderWith(backupSource());

    testState.setSyncSourcesData({
      sources: [backupSource({
        enabled: false,
        interval: "2h",
        settings: { destination: "/mnt/refetched", keep_count: 10, compress: false, mode: "incremental" },
      })],
    });

    await waitFor(() => {
      expect(getByRole("switch", { name: "Automatic sync" })).not.toBeChecked();
      expect(getByLabelText("Sync interval")).toHaveValue("2h");
      expect(getByLabelText("Backup directory")).toHaveValue("/mnt/refetched");
      expect(getByLabelText("Backups to retain")).toHaveValue("10");
    });
  });

  it("preserves the whole local draft when a background refetch arrives while dirty", async () => {
    const { getByLabelText, getByRole } = renderWith(backupSource());

    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/mnt/local-draft" } });
    testState.setSyncSourcesData({
      sources: [backupSource({
        enabled: false,
        interval: "2h",
        settings: { destination: "/mnt/refetched", keep_count: 10, compress: false, mode: "incremental" },
      })],
    });

    await waitFor(() => {
      expect(getByLabelText("Backup directory")).toHaveValue("/mnt/local-draft");
      expect(getByLabelText("Sync interval")).toHaveValue("");
      expect(getByRole("switch", { name: "Automatic sync" })).toBeChecked();
      expect(within(configurationForm()).getByRole("button", { name: "Save changes" })).toBeEnabled();
    });
  });

  it("places a structured server error beside its field and clears it on edit", async () => {
    testState.updateConfiguration.mockRejectedValueOnce(
      new SyncSourceConfigurationError("Backup directory is not writable", "settings.destination")
    );
    const { findByText, getByLabelText, queryByText } = renderWith(backupSource());
    const destination = getByLabelText("Backup directory");

    fireEvent.input(destination, { target: { value: "/bad" } });
    fireEvent.click(within(configurationForm()).getByRole("button", { name: "Save changes" }));

    expect(await findByText("Backup directory is not writable")).toBeInTheDocument();
    expect(destination).toHaveValue("/bad");
    expect(getByLabelText("Backup directory")).toHaveAttribute("aria-invalid", "true");
    expect(getByLabelText("Backup directory")).toHaveAttribute(
      "aria-describedby",
      "sync-error-destination"
    );

    await waitFor(() => expect(getByLabelText("Backup directory")).toBeEnabled());
    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/better" } });

    await waitFor(() => {
      expect(queryByText("Backup directory is not writable")).not.toBeInTheDocument();
      expect(getByLabelText("Backup directory")).not.toHaveAttribute("aria-invalid");
    });
  });

  it("shows an unstructured submission failure in the form footer", async () => {
    testState.updateConfiguration.mockRejectedValueOnce(new Error("Network unavailable"));
    const { findByText, getByLabelText } = renderWith(backupSource());

    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/mnt/new" } });
    fireEvent.click(within(configurationForm()).getByRole("button", { name: "Save changes" }));

    expect(await findByText("Network unavailable")).toHaveAttribute("role", "alert");
    expect(getByLabelText("Backup directory")).toHaveValue("/mnt/new");
  });

  it("blocks an invalid number locally", () => {
    const { getByLabelText, getByText } = renderWith(backupSource());

    fireEvent.input(getByLabelText("Backups to retain"), { target: { value: "9007199254740993" } });
    fireEvent.click(within(configurationForm()).getByRole("button", { name: "Save changes" }));

    expect(getByText("Must be a whole number in the safe integer range")).toBeInTheDocument();
    expect(testState.updateConfiguration).not.toHaveBeenCalled();
  });

  it("blocks duplicate submissions while the combined PATCH is pending", async () => {
    const pending = deferred<SyncSourceInfo>();
    testState.updateConfiguration.mockImplementationOnce(() => pending.promise);
    const { getByLabelText } = renderWith(backupSource());
    const form = configurationForm();

    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/mnt/pending" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(testState.updateConfiguration).toHaveBeenCalledTimes(1);
      expect(within(form).getByRole("button", { name: "Saving changes..." })).toBeDisabled();
      expect(within(form).getByRole("radio", { name: "incremental" })).toBeDisabled();
    });

    fireEvent.submit(form);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(testState.updateConfiguration).toHaveBeenCalledTimes(1);

    pending.resolve(backupSource({
      settings: { destination: "/mnt/pending", keep_count: 24, compress: true, mode: "full" },
    }));
    await waitFor(() => {
      expect(within(form).getByRole("button", { name: "Save changes" })).toBeDisabled();
    });
  });

  it("ignores an A-to-B-to-A stale save completion without overwriting the newer draft", async () => {
    const stale = deferred<SyncSourceInfo>();
    testState.updateConfiguration.mockImplementationOnce(() => stale.promise);
    const { getByLabelText } = renderWith(backupSource(), elsewhereSource());

    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/mnt/stale" } });
    fireEvent.click(within(configurationForm()).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(testState.updateConfiguration).toHaveBeenCalledTimes(1));

    testState.setRouteSource("elsewhere");
    await waitFor(() => expect(getByLabelText("Backup directory")).toHaveValue("/tmp/elsewhere"));
    testState.setRouteSource("backup");
    await waitFor(() => expect(getByLabelText("Backup directory")).toHaveValue("/tmp/backups"));

    const newerDraft = getByLabelText("Backup directory");
    expect(newerDraft).toBeEnabled();
    fireEvent.input(newerDraft, { target: { value: "/mnt/newer" } });
    expect(within(configurationForm()).getByRole("button", { name: "Save changes" })).toBeDisabled();

    stale.resolve(backupSource({
      settings: { destination: "/mnt/stale", keep_count: 24, compress: true, mode: "full" },
    }));

    await waitFor(() => {
      expect(getByLabelText("Backup directory")).toHaveValue("/mnt/newer");
      expect(within(configurationForm()).getByRole("button", { name: "Save changes" })).toBeEnabled();
    });

    fireEvent.click(within(configurationForm()).getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      expect(testState.updateConfiguration).toHaveBeenCalledTimes(2);
      expect(testState.updateConfiguration).toHaveBeenLastCalledWith({
        source: "backup",
        patch: { settings: { destination: "/mnt/newer" } },
      });
    });
  });

  it("guards dirty in-app navigation and browser unload, but leaves pristine navigation alone", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { getByLabelText } = renderWith(backupSource());
    const guard = beforeLeaveGuard();

    const pristineLeave = leaveEvent();
    guard(pristineLeave.event);
    expect(pristineLeave.preventDefault).not.toHaveBeenCalled();

    const pristineUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(pristineUnload);
    expect(pristineUnload.defaultPrevented).toBe(false);

    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "/mnt/dirty" } });

    const cancelledLeave = leaveEvent();
    guard(cancelledLeave.event);
    expect(cancelledLeave.preventDefault).toHaveBeenCalledOnce();
    expect(cancelledLeave.retry).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    const acceptedLeave = leaveEvent();
    guard(acceptedLeave.event);
    expect(acceptedLeave.preventDefault).toHaveBeenCalledOnce();
    expect(acceptedLeave.retry).toHaveBeenCalledWith(true);

    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);
  });

  it("falls back to Overview without maintenance and keeps Sync Now on Settings", () => {
    testState.tab = "maintenance";
    const view = renderWith(backupSource());
    expect(view.queryByText("Maintenance")).toBeNull();
    expect(view.getByText("Run history")).toBeVisible();
    expect(view.queryByRole("form")).toBeNull();
    fireEvent.click(view.getByText("Settings"));
    expect(view.getByRole("form", { name: "Source configuration" })).toBeVisible();
    expect(view.queryByText("Run history")).toBeNull();
    expect(view.getByText("Sync Now")).toBeEnabled();
  });

  it("shows a queued sync job before its run-history row exists", () => {
    testState.tab = undefined;
    testState.statusQuery = loadedQuery({
      scheduler: { enabled: true, sources: [] },
      queue: [{
        id: 42,
        kind: "sync",
        source: "backup",
        status: "queued",
        enqueuedAt: "2026-07-10 12:00:00",
        startedAt: null,
      }],
    });

    const { getByText, queryByText } = renderWith(backupSource());

    expect(getByText("Queued")).toBeInTheDocument();
    expect(getByText("#42")).toBeInTheDocument();
    expect(queryByText("No runs recorded yet.")).not.toBeInTheDocument();
  });

  it("charts remaining queue depth metadata in chronological order", () => {
    testState.tab = undefined;
    testState.setRouteSource("attachment-descriptions");
    testState.historyQuery = loadedQuery({
      entries: [
        historyEntry(2, "2026-07-10 13:05:00", 1200),
        historyEntry(1, "2026-07-10 12:05:00", 1500),
      ],
      count: 2,
    });

    const { getByRole, getByTestId, getByText } = renderWith(backupSource({
      name: "attachment-descriptions",
      description: "Generate AI descriptions for new image attachments",
      settings: {},
      settingsSchema: [],
    }));

    expect(getByText("Remaining queue depth")).toBeInTheDocument();
    expect(getByText("1,200")).toBeInTheDocument();
    expect(getByText("300 fewer since first sample")).toBeInTheDocument();
    expect(getByRole("img")).toHaveAccessibleName(
      "Remaining queue depth over time. Latest 1,200; 300 fewer since first sample."
    );

    const option = JSON.parse(getByTestId("queue-depth-chart").dataset.option ?? "null");
    expect(option.series[0].data).toEqual([
      ["2026-07-10T12:05:00Z", 1500],
      ["2026-07-10T13:05:00Z", 1200],
    ]);
  });

  it("renders blocked and deferred skipped runs differently", () => {
    testState.tab = undefined;
    const reason = "Spotify missing refresh token. Run: bun run src/platforms/spotify/parser-api.ts auth";
    testState.historyQuery = loadedQuery({
      entries: [
        historyEntry(2, "2026-07-10 13:05:00", 0, {
          skipped: 1,
          error: reason,
          metadata: null,
        }),
        historyEntry(1, "2026-07-10 12:05:00", 0, {
          skipped: 1,
          metadata: '{"guard":"network","skipReason":"offline"}',
        }),
      ],
      count: 2,
    });

    const { getByText } = renderWith(backupSource());
    const blocked = getByText(`Blocked: ${reason.slice(0, 60)}`);
    const deferred = getByText("Deferred: offline");

    expect(blocked).toHaveClass("text-red-400");
    expect(blocked).toHaveAttribute("title", reason);
    expect(deferred).toHaveClass("text-yellow-800");
  });

  it("says in the header why the last run was deferred", () => {
    testState.tab = undefined;
    const lastRun = {
      time: "2026-07-10T12:05:00Z", success: true, skipped: true, skipReason: "Network is metered (expensive)",
      interrupted: false, isRunning: false, eventsAdded: 0, eventsUpdated: 0, error: null, durationMs: 0,
    };
    testState.statusQuery = loadedQuery({
      scheduler: { enabled: true, sources: [{ source: "backup", enabled: true, intervalMs: 1_800_000, lastRun, nextRunAt: null, live: null }] },
      queue: [],
    });

    const { getByText } = renderWith(backupSource());
    expect(getByText("Last run deferred: Network is metered (expensive)")).toBeInTheDocument();
  });

  it("shows an interrupted run quietly and leaves it out of the success rate", () => {
    testState.tab = undefined;
    const lastRun = {
      time: "2026-07-10T14:05:00Z", success: false, skipped: false, skipReason: null,
      interrupted: true, isRunning: false, eventsAdded: 0, eventsUpdated: 0, error: "The operation was aborted.", durationMs: 0,
    };
    testState.statusQuery = loadedQuery({
      scheduler: { enabled: true, sources: [{ source: "backup", enabled: true, intervalMs: 1_800_000, lastRun, nextRunAt: null, live: null }] },
      queue: [],
    });
    testState.historyQuery = loadedQuery({
      entries: [
        historyEntry(3, "2026-07-10 14:05:00", 0, { success: 0, error: "The operation was aborted.", metadata: '{"cancelled":true}' }),
        historyEntry(2, "2026-07-10 13:05:00", 0, { success: 0, error: "Disk full" }),
        historyEntry(1, "2026-07-10 12:05:00", 0),
      ],
      count: 3,
    });

    const { getAllByText, getByText, getAllByRole, queryByText } = renderWith(backupSource());
    // The badge and the run history row.
    expect(getAllByText("Interrupted")).toHaveLength(2);
    expect(queryByText(/aborted/)).toBeNull();
    expect(getByText("1 ok / 1 fail")).toBeInTheDocument();
    fireEvent.click(getAllByRole("button", { name: "show metadata" })[0]);
    expect(getByText(/"cancelled": true/)).toBeInTheDocument();
  });

  it("includes blocked runs in the success-rate breakdown", () => {
    testState.tab = undefined;
    testState.historyQuery = loadedQuery({
      entries: [
        historyEntry(4, "2026-07-10 15:05:00", 0),
        historyEntry(3, "2026-07-10 14:05:00", 0),
        historyEntry(2, "2026-07-10 13:05:00", 0, {
          success: 0,
          error: "Service unavailable",
        }),
        historyEntry(1, "2026-07-10 12:05:00", 0, {
          skipped: 1,
          error: "Authentication required",
        }),
      ],
      count: 4,
    });

    const { getByText } = renderWith(backupSource());

    expect(getByText("67%")).toBeInTheDocument();
    expect(getByText("2 ok / 1 fail / 1 blocked")).toBeInTheDocument();
  });
});

describe("SyncSourceDetailView secret rows", () => {
  beforeEach(() => {
    testState.tab = "settings";
    testState.setRouteSource("backup");
    testState.statusQuery = { data: undefined, isError: false, refetch: vi.fn() };
    testState.historyQuery = loadedQuery({ entries: [], count: 0 });
    testState.updateConfiguration.mockReset();
    testState.saveSecret.mockReset();
    testState.saveSecret.mockResolvedValue(undefined);
  });

  it("can't be entered while the URL it is for has an unsaved edit", () => {
    const { getByLabelText, getByRole, getByText } = renderWith(backupSource({ settings: MEDIA_SERVER, secrets: [tokenSecret()] }));
    expect(getByRole("button", { name: "Replace" })).toBeEnabled();
    fireEvent.input(getByLabelText("Backup directory"), { target: { value: "https://other.example.com" } });
    expect(getByRole("button", { name: "Replace" })).toBeDisabled();
    expect(getByText(/Save the Backup directory change first/)).toBeInTheDocument();
  });

  it("shows a stored secret as set and replaces it on Enter without saving the form", async () => {
    const { getByLabelText, getByRole, getByText, queryByRole } = renderWith(backupSource({ settings: MEDIA_SERVER, secrets: [tokenSecret()] }));

    expect(getByText("https://media.example.com")).toBeInTheDocument();
    expect(getByRole("button", { name: "Remove" })).toBeEnabled();
    expect(queryByRole("textbox", { name: "Server token" })).not.toBeInTheDocument();

    fireEvent.click(getByRole("button", { name: "Replace" }));
    const input = getByLabelText("Server token");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveValue("");
    fireEvent.input(input, { target: { value: "new-example-token" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Sent with the origin of the saved setting it is for.
    expect(testState.saveSecret).toHaveBeenCalledWith("EXAMPLE_TOKEN", "new-example-token", "https://media.example.com");
    expect(testState.updateConfiguration).not.toHaveBeenCalled();
  });

  it("follows a saved secret's status though the rest of the source is unchanged", async () => {
    const { findByRole, queryByRole } = renderWith(backupSource({
      secrets: [tokenSecret({ source: null, updatedAt: null, origin: null })],
    }));
    expect(queryByRole("button", { name: "Replace" })).not.toBeInTheDocument();
    testState.setSyncSourcesData({ sources: [backupSource({ secrets: [tokenSecret()] })] });
    expect(await findByRole("button", { name: "Replace" })).toBeInTheDocument();
  });

  it("removes a stored secret", () => {
    const { getByRole } = renderWith(backupSource({ settings: MEDIA_SERVER, secrets: [tokenSecret()] }));
    fireEvent.click(getByRole("button", { name: "Remove" }));
    expect(testState.saveSecret).toHaveBeenCalledWith("EXAMPLE_TOKEN", null, "https://media.example.com");
  });

  it("is read-only while the environment file sets it", () => {
    const { getByText, queryByRole } = renderWith(backupSource({
      secrets: [tokenSecret({ source: "environment", updatedAt: null, origin: null })],
    }));
    expect(getByText(/Set in the environment file/)).toBeInTheDocument();
    expect(queryByRole("button", { name: "Replace" })).not.toBeInTheDocument();
    expect(queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("waits for the URL it is bound to", () => {
    const { getByRole, getByText } = renderWith(backupSource({
      secrets: [tokenSecret({ source: null, updatedAt: null, origin: null, canSet: false })],
    }));
    expect(getByText(/Save Backup directory first/)).toBeInTheDocument();
    expect(getByRole("button", { name: "Set server token" })).toBeDisabled();
  });
});
