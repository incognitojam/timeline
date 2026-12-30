import { PHONE_SKIP_REASON } from "@shared/live-status";
import { uploadName } from "@platforms/bank/shared/statement";
import { matchesInboxPattern } from "@shared/inbox-upload";
import { takeShare } from "../lib/share";
import InboxImport from "./InboxImport";
import { A, useSearchParams } from "@solidjs/router";
import {
  describeQuiet,
  QUIET_RULE_SUMMARY,
  type QuietSourceFreshness as QuietSource,
  type SourceFreshness,
} from "@shared/source-freshness";
import { getSourceDefinition, sourceLabel } from "@shared/sources";
import { createMemo, createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import {
  type InboxSourcesResponse,
  type InboxSourceInfo,
  type SchedulerSourceStatus,
  type Job,
  type SyncHistoryEntry,
  ApiError,
  waitForJob,
} from "../lib/api";
import { formatDuration, formatFileSize, formatIntervalMs, formatRelativeTime, formatShortDuration } from "../lib/format";
import { useInboxSources, useServiceStatus, useSyncHistory, useSyncSources, useTriggerSyncSource } from "../lib/queries";
import { SYNC_HISTORY_LIMIT } from "../lib/query-params";
import { getSourceColorValue } from "../lib/source-styles";
import { syncAuthStatusBadge, syncStatusBadgeClass } from "../lib/sync-auth-status";
import { historyStatusLabel, QUIET_TONE } from "../lib/sync-history";
import { summarizeSyncJob } from "../lib/sync-jobs";
import BankImport, { STATEMENT_EXTENSIONS } from "../platforms/bank/BankImport";
import { IconAdd, IconChevronLeft, IconChevronRight, IconCloudUpload, IconSearch, IconWarning } from "../ui/icons";
import LiveStatusLine from "./LiveStatusLine";
import SourceIcon from "./SourceIcon";

type ActivityEntry =
  | { type: "job"; job: Job }
  | { type: "history"; entry: SyncHistoryEntry };

function timestampToIso(timestamp: string): string {
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(timestamp)) return timestamp;
  return `${timestamp.replace(" ", "T")}Z`;
}

function jobSource(job: Job): string {
  return job.source ?? job.kind;
}

function jobActivityLabel(job: Job): string {
  if (job.kind === "sync") return "Sync";
  if (job.kind === "inbox-process") return "Inbox";
  if (job.kind === "transcribe") return "Transcribe";
  return job.kind;
}

type SyncActionState = "idle" | "queueing" | "queued" | "running" | "disabled";
type PendingSyncActionState = Extract<SyncActionState, "queueing" | "queued" | "running">;
type SyncMessage = { message: string; success: boolean };

const SYNC_ACTION_LABEL: Record<SyncActionState, string> = {
  idle: "Sync now",
  queueing: "Queueing…",
  queued: "Queued",
  running: "Running…",
  disabled: "Disabled",
};

const SYNC_ACTION_TITLE: Record<SyncActionState, string> = {
  idle: "Queue a sync run for this source",
  queueing: "Sending the sync request…",
  queued: "A sync run is already queued for this source",
  running: "A sync run is already in progress for this source",
  disabled: "This source is disabled in the scheduler",
};

function activeSyncJobFor(queue: Job[], source: string): Job | null {
  return (
    queue.find(
      (job) =>
        job.kind === "sync" &&
        job.source === source &&
        // A conversation refresh is not a sync of the whole source.
        job.payload.refresh === undefined &&
        (job.status === "queued" || job.status === "running")
    ) ?? null
  );
}

// Some inbox formats use a different identifier from their Timeline source.
function inboxIcon(parser: string) {
  switch (parser) {
    case "cube-acr": return "call-recordings";
    case "jellyfin-activity": return "jellyfin";
    case "whatsapp-backup": return "whatsapp";
    case "google-timeline": return "google-location";
    default: return parser;
  }
}

function parserLabel(inbox: InboxSourcesResponse, parser: string): string {
  return getSourceDefinition(parser)?.label ?? inbox.parsers.find((candidate) => candidate.name === parser)?.label ?? parser;
}

/** Why inbox sources can't be edited yet, what config.toml still holds, and a change the worker couldn't apply. */
function InboxSourceNotices(props: { inbox: InboxSourcesResponse }) {
  return (
    <>
      <Show when={!props.inbox.imported}>
        <div role="status" class="mb-3 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          These sources are still read from <span class="font-mono">config.toml</span>: the service couldn't move them into
          its database when it started, so they can't be edited here yet. Check the service log, then restart the service.
        </div>
      </Show>
      <Show when={props.inbox.ignoredTomlSections}>
        <div role="status" class="mb-3 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          <span class="font-mono">config.toml</span> still has <span class="font-mono">[inbox.sources.*]</span> sections. They were
          copied here and are now ignored; once these sources look right, you can delete those sections.
        </div>
      </Show>
      <Show when={props.inbox.reloadError}>
        {(error) => (
          <div role="alert" class="mb-3 rounded-lg border border-destructive/40 bg-card px-4 py-3 text-sm text-destructive">
            The last change was saved but couldn't be applied, so the inbox keeps watching as before: {error()}
          </div>
        )}
      </Show>
    </>
  );
}

function SyncStatePip(props: { state: SyncActionState }) {
  return (
    <Show when={props.state === "queueing" || props.state === "queued" || props.state === "running"}>
      <span
        aria-hidden="true"
        class={`h-1.5 w-1.5 shrink-0 rounded-full ${
          props.state === "running"
            ? "bg-yellow-400"
            : props.state === "queueing"
              ? "bg-yellow-400/60 animate-pulse motion-reduce:animate-none"
              : "border border-yellow-400/70"
        }`}
      />
    </Show>
  );
}

/** A sync row's newest event, flagged when the source has gone quiet. */
function NewestEventLine(props: { entry: SourceFreshness | undefined }) {
  const newestAt = () => {
    const entry = props.entry;
    return entry && "newestAt" in entry ? entry.newestAt : null;
  };
  const quiet = (): QuietSource | null => {
    const entry = props.entry;
    return entry?.status === "quiet" ? entry : null;
  };
  return (
    <Show when={newestAt()}>
      {(newest) => (
        <div class={`text-xs mb-2 ${quiet() ? QUIET_TONE : "text-muted-foreground"}`} title={QUIET_RULE_SUMMARY}>
          <div class="flex items-center gap-1">
            <Show when={quiet()}>
              <IconWarning class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </Show>
            <span>
              {quiet() ? "Quiet: newest event " : "Newest event "}
              <span class="font-mono">{formatRelativeTime(newest())}</span>
            </span>
          </div>
          <Show when={quiet()}>
            {(entry) => (
              <div>
                Usually at most <span class="font-mono">{entry().usualGapDays}d</span> without new events
              </div>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}

function ActivitySourceLabel(props: { source: string; linked: boolean }) {
  const content = () => (
    <>
      <SourceIcon class="size-5 shrink-0" style={{ color: getSourceColorValue(props.source) }} source={props.source} />
      <span>{sourceLabel(props.source)}</span>
    </>
  );

  return (
    <Show
      when={props.linked}
      fallback={<span class="inline-flex items-center gap-1.5">{content()}</span>}
    >
      <A
        href={`/sync/${encodeURIComponent(props.source)}`}
        aria-label={`View ${sourceLabel(props.source)} sync details`}
        class="inline-flex items-center gap-1.5 rounded-sm text-inherit no-underline hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {content()}
      </A>
    </Show>
  );
}

export default function SyncView() {
  const statusQuery = useServiceStatus();
  const historyQuery = useSyncHistory(() => ({ limit: SYNC_HISTORY_LIMIT }));
  const inboxSourcesQuery = useInboxSources();
  const syncSourcesQuery = useSyncSources();
  const triggerSyncMutation = useTriggerSyncSource();

  const status = () => statusQuery.data ?? null;
  const history = () => historyQuery.data?.entries ?? [];
  const inboxSources = () => inboxSourcesQuery.data ?? null;

  const [pendingSyncActions, setPendingSyncActions] = createSignal<Record<string, PendingSyncActionState>>({});
  const [syncMessages, setSyncMessages] = createSignal<Record<string, SyncMessage>>({});

  // All in-flight sync-trigger polls. handleTriggerSync registers its own
  // AbortController here for the duration of the poll, so the cleanup hook
  // can abort everything when the component unmounts.
  const activeSyncPolls = new Set<AbortController>();

  // History filter
  const [historyFilter, setHistoryFilter] = createSignal("");

  async function refresh() {
    await Promise.all([statusQuery.refetch(), historyQuery.refetch()]);
  }

  function setPendingSyncAction(source: string, state: PendingSyncActionState | null) {
    setPendingSyncActions((states) => {
      const next = { ...states };
      if (state === null) delete next[source];
      else next[source] = state;
      return next;
    });
  }

  function setSyncMessage(source: string, message: SyncMessage | null) {
    setSyncMessages((messages) => {
      const next = { ...messages };
      if (message === null) delete next[source];
      else next[source] = message;
      return next;
    });
  }

  onCleanup(() => {
    for (const controller of activeSyncPolls) {
      controller.abort();
    }
    activeSyncPolls.clear();
  });

  async function handleTriggerSync(source: string) {
    setPendingSyncAction(source, "queueing");
    setSyncMessage(source, null);

    const controller = new AbortController();
    activeSyncPolls.add(controller);

    try {
      const result = await triggerSyncMutation.mutateAsync(source);
      if (controller.signal.aborted) return;
      if (!result.success || !result.jobId) {
        setSyncMessage(source, { message: result.message, success: false });
        return;
      }
      setPendingSyncAction(source, "queued");
      if (result.deduped) {
        setSyncMessage(source, { message: result.message, success: true });
      }
      try {
        const finalJob = await waitForJob(result.jobId, {
          intervalMs: 1000,
          signal: controller.signal,
          onUpdate: (job) => {
            if (job.status === "queued" || job.status === "running") {
              setPendingSyncAction(source, job.status);
            }
          },
        });
        if (controller.signal.aborted) return;
        const summary = summarizeSyncJob(finalJob);
        setSyncMessage(source, summary);
      } catch {
        if (controller.signal.aborted) return;
        setSyncMessage(source, { message: "Lost track of job — refresh to see result", success: false });
      }
      if (!controller.signal.aborted) {
        await refresh();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      setSyncMessage(source, { message: error instanceof ApiError ? error.message : "Failed to trigger sync", success: false });
    } finally {
      activeSyncPolls.delete(controller);
      setPendingSyncAction(source, null);
    }
  }

  const filteredHistory = () => {
    const filter = historyFilter();
    if (!filter) return history();
    return history().filter((e) => e.source === filter);
  };

  const freshnessFor = (source: string) => status()?.freshness.find((entry) => entry.source === source);
  // File imports have no scheduled row to carry the warning.
  const quietImports = (): QuietSource[] => {
    const s = status();
    if (!s) return [];
    return s.freshness.filter(
      (entry): entry is QuietSource =>
        entry.status === "quiet" && !s.scheduler.sources.some((source) => source.source === entry.source),
    );
  };

  const queuedJobs = () => status()?.queue.filter((job) => job.status === "queued") ?? [];
  const isSyncSource = (source: string) => syncSourcesQuery.data?.sources.some((entry) => entry.name === source) ?? false;
  const notSetUp = () =>
    (syncSourcesQuery.data?.sources ?? [])
      .filter((source) => !source.configured)
      .sort((a, b) => sourceLabel(a.name).localeCompare(sourceLabel(b.name)));

  const filteredActivity = (): ActivityEntry[] => {
    const filter = historyFilter();
    const jobs = queuedJobs()
      .filter((job) => !filter || jobSource(job) === filter)
      .map((job) => ({ type: "job" as const, job }));
    return [
      ...jobs,
      ...filteredHistory().map((entry) => ({ type: "history" as const, entry })),
    ];
  };

  // Unique sources in history for filter dropdown
  const historySources = () => {
    const sources = new Set([
      ...history().map((e) => e.source),
      ...queuedJobs().map(jobSource),
    ]);
    return Array.from(sources).sort((a, b) => sourceLabel(a).localeCompare(sourceLabel(b)));
  };

  const [params, navigate] = useSearchParams<{ tab: string; import: string }>();
  const tab = () => params.tab === "activity" || params.tab === "service" || params.tab === "add" || params.tab === "bank" ? params.tab : "sources";
  const go = (tab?: string) => {
    if (tab === "activity") setHistoryFilter("");
    navigate({ tab, import: undefined });
  };
  const [search, setSearch] = createSignal("");
  // Refetching an unchanged inbox after upload must not reset its job tracker.
  const target = createMemo(
    () => inboxSources()?.sources.find(item => item.enabled && item.name === params.import), undefined,
    { equals: (a, b) => a?.name === b?.name && a?.updatedAt === b?.updatedAt && a?.parser === b?.parser && a?.account === b?.account && a?.type === b?.type },
  );
  const lastImport = (name: string) => {
    const date = status()?.inbox.sources.find(item => item.source === name)?.lastProcessed;
    return date ? timestampToIso(date) : undefined;
  };
  const inboxLabel = (item: InboxSourceInfo) => {
    // Each bank account is its own source, so the account tells them apart.
    if (item.parser === "bank" && item.account) return item.account;
    const inbox = inboxSources();
    return inbox ? parserLabel(inbox, item.parser) : sourceLabel(item.parser);
  };
  type Source = SchedulerSourceStatus | InboxSourceInfo;
  const label = (item: Source) => "parser" in item ? inboxLabel(item) : sourceLabel(item.source);
  const sources = createMemo((): Source[] =>
    [...(status()?.scheduler.sources ?? []), ...(inboxSources()?.sources ?? [])]
      .sort((a, b) => label(a).localeCompare(label(b))));
  const sourcesIncomplete = () => (statusQuery.isError && !status()) || (inboxSourcesQuery.isError && !inboxSources());
  const matches = createMemo(() => {
    const query = search().trim().toLowerCase();
    return sources().filter(item => [label(item), ...("parser" in item
      ? [item.name, item.parser, item.account] : [item.source])].some(value => value?.toLowerCase().includes(query)));
  });

  function SyncAction(props: { item: SchedulerSourceStatus }) {
    const source = props.item;
    const activeJob = () => activeSyncJobFor(status()?.queue ?? [], source.source);
    const actionState = (): SyncActionState => {
      const pendingState = pendingSyncActions()[source.source];
      if (pendingState) return pendingState;
      const job = activeJob();
      if (job?.status === "running" || source.isRunning || source.lastRun?.isRunning) return "running";
      if (job) return "queued";
      if (!source.enabled) return "disabled";
      return "idle";
    };
    const triggerEnabled = () => {
      const state = actionState();
      return source.enabled && (
        state === "idle" ||
        (state === "queued" && pendingSyncActions()[source.source] === undefined)
      );
    };
    const actionTitle = () => {
      if (actionState() === "queued" && triggerEnabled()) {
        return "Prioritize this queued sync";
      }
      return SYNC_ACTION_TITLE[actionState()];
    };
    return (
      <button type="button" class="relative flex items-center gap-1 rounded-md px-2 py-2 font-medium text-primary enabled:hover:bg-primary/10 disabled:text-muted-foreground"
        disabled={!triggerEnabled()} title={actionTitle()} onClick={() => handleTriggerSync(source.source)}>
        <SyncStatePip state={actionState()} />
        {SYNC_ACTION_LABEL[actionState()]}
      </button>
    );
  }

  function SourceRow(props: { item: Source }) {
    const item = props.item;
    const inbox = "parser" in item ? item : undefined;
    const sync = "source" in item ? item : undefined;
    const id = "parser" in item ? inboxIcon(item.parser) : item.source;
    const href = "parser" in item ? `/sync/inbox/${encodeURIComponent(item.name)}` : `/sync/${encodeURIComponent(item.source)}`;
    const authBadge = () => {
      const info = syncSourcesQuery.data?.sources.find(entry => entry.name === id);
      const auth = info?.authStatus;
      if (sync && auth === "connected" && info?.connection?.newPermissions) {
        return { label: "New permissions available", tone: "text-primary" };
      }
      return sync && auth !== "connected" ? syncAuthStatusBadge(auth) : null;
    };
    const subtitle = () => {
      if ("parser" in item) {
        const method = item.type === "rclone" ? "Remote folder" : item.parser === "claude" ? "File import" : "Watched folder";
        if (item.parser === "bank") return `Bank · ${method}`;
        return [method, item.name !== item.parser && item.name, item.account].filter(Boolean).join(" · ");
      }
      return item.intervalMs === 3600000 ? "Every hour" : `Every ${formatIntervalMs(item.intervalMs)}`;
    };
    const time = () => {
      if ("parser" in item) {
        if (statusQuery.isError && !status()) return "Status unavailable";
        const last = lastImport(item.name);
        return last ? formatRelativeTime(last) : "No imports yet";
      }
      if (item.lastRun?.isRunning) return `Started ${formatRelativeTime(item.lastRun.time)}`;
      return item.lastRun ? formatRelativeTime(item.lastRun.time) : "No runs yet";
    };
    return (
      <li class="border-b border-border py-2">
        <div class="relative flex items-center gap-2 text-[13px] sm:text-sm min-h-12">
          <A href={href} aria-label={inbox ? `${inbox.name}, ${label(item)}${inbox.enabled ? "" : ", off"}` : `View ${label(item)} sync details`}
            class="flex items-center gap-2 sm:gap-3 min-w-0 flex-1 no-underline text-inherit hover:text-primary after:absolute after:inset-0">
            <SourceIcon source={id} class="size-6 shrink-0" style={{ color: getSourceColorValue(id) }} />
            <span class="min-w-0">
              <span class="block font-medium break-words text-sm">{label(item)}</span>
              <span class="block text-xs text-muted-foreground break-words">{subtitle()}<span class="sm:hidden"> · {time()}</span></span>
            </span>
            <span class="hidden sm:block w-1/3 ml-auto text-muted-foreground text-[13px] tabular-nums">{time()}</span>
          </A>
          <div class="flex justify-end sm:w-28 shrink-0">
            {"parser" in item ? (
              <Show when={item.enabled} fallback={<span class="text-muted-foreground px-2">Off</span>}>
                <button type="button" aria-label={`Import ${item.name}`} onClick={() => navigate({ import: item.name, tab: undefined })}
                  class="relative inline-flex items-center gap-1.5 rounded-lg text-primary bg-primary/10 hover:bg-primary/20 px-2.5 py-2 font-medium">
                  <IconCloudUpload class="size-4" /> Import
                </button>
              </Show>
            ) : <SyncAction item={item} />}
          </div>
          <IconChevronRight class="size-5 text-muted-foreground pointer-events-none" aria-hidden="true" />
        </div>
        <Show when={sync}>{entry => (
          <div class="pl-8 sm:pl-9 text-xs break-words">
            <Show when={authBadge()}>{badge => <span class={`${syncStatusBadgeClass} ${badge().tone}`}>{badge().label}</span>}</Show>
            <Show when={entry().lastRun}>{run => (
              <Show when={!run().interrupted} fallback={<p class={QUIET_TONE}>Interrupted</p>}>
                <Show when={!run().isRunning && (run().skipped || !run().success || run().error)
                  && !(run().skipReason === PHONE_SKIP_REASON && entry().live?.state === "phone_not_responding")}>
                  <p class={run().skipped ? QUIET_TONE : "text-destructive"}>{run().skipped ? "Deferred" : "Failed"}
                    <Show when={run().skipReason ?? run().error}>{reason => <>: {reason()}</>}</Show>
                  </p>
                </Show>
              </Show>
            )}</Show>
            <LiveStatusLine status={entry().live} />
            <NewestEventLine entry={freshnessFor(id)} />
            <Show when={syncMessages()[id]}>{msg => (
              <p role="status" class={msg().success ? "text-primary" : "text-destructive"}>{msg().message}</p>
            )}</Show>
          </div>
        )}</Show>
      </li>
    );
  }

  function importScreen(source: InboxSourceInfo, takeFiles?: () => File[]) {
    return source.parser === "bank" ? (
      <BankImport takeSharedFiles={takeFiles} source={source} sources={inboxSources()?.sources ?? []} back={() => go()} refresh={refresh} />
    ) : (
      <InboxImport takeSharedFiles={takeFiles} source={source} icon={inboxIcon(source.parser)} label={inboxLabel(source)} automatic={!!inboxSources()?.claudeDownloads}
        lastImport={lastImport(source.name)} back={() => go()} activity={() => go("activity")} refresh={refresh} />
    );
  }

  function SharedImport() {
    let active = true;
    let selection: File[] = [];
    function takeFiles() {
      const files = selection;
      selection = [];
      const source = selected();
      if (!source || source === "new-bank" || source.parser === "bank") return files;
      return files.map(file => {
        const name = uploadFilename(file.name, source);
        return name === file.name ? file : new File([file], name, { type: file.type });
      });
    }
    // The inbox scanner uses case-sensitive globs. Preserve exact matches.
    function uploadFilename(name: string, source: InboxSourceInfo) {
      if (source.patterns?.some(pattern => matchesInboxPattern(name, pattern, true))) return name;
      return name.replace(/\.[^.]+$/, ext => ext.toLowerCase());
    }
    // Keep the initial matches stable when an upload refetches the source list.
    const [received, { mutate }] = createResource(async () => {
      const [files, result] = await Promise.all([takeShare(), inboxSourcesQuery.refetch({ cancelRefetch: false })]);
      if (!active || !files || files === "oversize") return files === "oversize" ? "oversize" : null;
      selection = files;
      return { files: files.map(({ name, size }) => ({ name, size })), inbox: result.data };
    });
    const clear = () => {
      active = false;
      selection = [];
      mutate(null);
    };
    window.addEventListener("pagehide", clear);
    onCleanup(() => {
      active = false;
      selection = [];
      window.removeEventListener("pagehide", clear);
    });
    type Destination = InboxSourceInfo | "new-bank";
    const [picked, setPicked] = createSignal<Destination>();
    const share = () => {
      const data = received();
      return data === "oversize" ? null : data;
    };
    const files = () => share()?.files ?? [];
    const total = () => files().reduce((sum, file) => sum + file.size, 0);
    const matches = createMemo(() => {
      const inbox = share()?.inbox;
      if (!inbox || !files().length) return [];
      const statements = files().every(file => STATEMENT_EXTENSIONS.some(ext => file.name.toLowerCase().endsWith(ext)));
      const choices: Destination[] = inbox.sources.filter(source => {
        if (!source.enabled || (files().length > 1 && source.parser !== "bank")) return false;
        const parser = inbox.parsers.find(item => item.name === source.parser);
        const defaults = parser?.defaultPatterns ?? [];
        const patterns = source.patterns ?? defaults;
        if (source.parser === "bank") {
          // The bank importer archives a generated filename, never the original, and a PDF as a CSV.
          return statements && patterns.some(pattern => matchesInboxPattern(uploadName("00000000"), pattern, true));
        }
        return files().every(({ name }) => !name.startsWith(".") && !name.includes("..") &&
          patterns.some(pattern => matchesInboxPattern(uploadFilename(name, source), pattern, true)) &&
          (!defaults.length || defaults.some(pattern => matchesInboxPattern(name, pattern))));
      });
      if (statements) choices.push("new-bank");
      return choices;
    });
    const selected = () => picked() ?? (matches().length === 1 ? matches()[0] : undefined);
    const problem = () => {
      if (received() === "oversize") return "Share less than 128 MiB at a time. For larger Google Timeline exports, choose the file in Sync.";
      if (!files().length) return "No shared files are available. Share them again from the other app.";
      if (!share()?.inbox) return "Couldn’t load import sources. Share the files again.";
      const source = selected();
      if (source && source !== "new-bank" && inboxSources() &&
          !inboxSources()?.sources.some(item => item.name === source.name && item.enabled && item.parser === source.parser)) {
        return "This source is no longer available. Share the files again.";
      }
    };
    return (
      <Show when={!received.loading} fallback={<p>Opening shared files…</p>}>
        <Switch>
          <Match when={problem()}>{message => (
            <section class="mx-auto max-w-2xl">
              <h2 class="font-display text-2xl mb-3">Shared files</h2>
              <p role="alert">{message()}</p>
              <button class="mt-4 text-primary" type="button" onClick={() => go()}>Back to sources</button>
            </section>
          )}</Match>
          <Match when={selected()} keyed>{source => source === "new-bank" ? (
            <BankImport takeSharedFiles={takeFiles} sources={inboxSources()?.sources ?? []} back={() => go()} refresh={refresh} />
          ) : importScreen(source, takeFiles)}</Match>
          <Match when={true}>
            <section class="mx-auto max-w-2xl">
              <button type="button" class="flex items-center gap-1 py-2 mb-3 text-primary" onClick={() => go()}><IconChevronLeft /> Sources</button>
              <h2 class="font-display text-2xl mb-2">{matches().length ? "Choose a source" : "No matching source"}</h2>
              <p class="break-all text-muted-foreground">{files().length === 1 ? files()[0].name : `${files().length} files`} · {formatFileSize(total())}</p>
              <Show when={matches().length} fallback={
                <div class="mt-6">
                  <p>No enabled source accepts {files().length === 1 ? "this file. Add a source, then share again." : "these files together. Try sharing one at a time."}</p>
                  <A class="mt-5 inline-flex items-center gap-2 rounded-full bg-primary px-5 py-3 font-medium text-primary-foreground" href="/sync?tab=add"><IconAdd /> Add source</A>
                </div>
              }>
                <p class="mt-6 mb-3">Which source should receive {files().length === 1 ? "this file" : "these files"}?</p>
                <div class="rounded-2xl border border-border bg-card divide-y divide-border">
                  <For each={matches()}>{source => {
                    const icon = source === "new-bank" ? "bank" : inboxIcon(source.parser);
                    const kind = source === "new-bank" || source.parser === "bank" ? "Bank statements" : inboxLabel(source);
                    const title = source === "new-bank" ? "New bank account" : source.account || kind;
                    return (
                      <button type="button" class="flex w-full items-center gap-3 p-4 text-left hover:bg-accent" onClick={() => setPicked(source)}>
                        <Show when={source !== "new-bank"} fallback={<IconAdd class="size-6 text-primary" />}>
                          <SourceIcon source={icon} class="size-6 shrink-0" style={{ color: getSourceColorValue(icon) }} />
                        </Show>
                        <span class="flex-1 min-w-0 break-words">
                          <span class="block font-medium">{title}</span>
                          <Show when={title !== kind}><span class="text-xs text-muted-foreground">{kind}</span></Show>
                        </span>
                        <IconChevronRight class="size-5 text-muted-foreground" />
                      </button>
                    );
                  }}</For>
                </div>
                <p class="mt-4 text-xs text-muted-foreground">Nothing uploads until you confirm.</p>
              </Show>
            </section>
          </Match>
        </Switch>
      </Show>
    );
  }

  return (
    <div class="h-full overflow-auto">
      <div class="max-w-4xl mx-auto px-4 py-6 text-sm">
        <Switch>
          <Match when={params.tab === "share"}><SharedImport /></Match>
          <Match when={params.import}>
            <Show when={target()} keyed fallback={
              <>
                <button type="button" class="mb-4 text-primary" onClick={() => go()}>Back to sources</button>
                <Show when={!inboxSourcesQuery.isError} fallback={<p role="alert">Failed to load inbox sources.</p>}>
                  <p>{inboxSourcesQuery.isPending ? "Loading…" : "This import source is unavailable."}</p>
                </Show>
              </>
            }>{source => importScreen(source)}</Show>
          </Match>
          <Match when={tab() === "bank"}>
            <BankImport sources={inboxSources()?.sources ?? []} back={() => go()} refresh={refresh} />
          </Match>
          <Match when={tab() === "add"}>
            <button type="button" class="flex items-center gap-1 text-primary py-2" onClick={() => go()}><IconChevronLeft /> Sources</button>
            <h2 class="font-display text-2xl my-3">Add source</h2>
            <Show when={inboxSourcesQuery.isError}><p role="alert">Failed to load inbox sources.</p></Show>
            <Show when={inboxSources()}>{inbox => <InboxSourceNotices inbox={inbox()} />}</Show>
            <Show when={inboxSources()?.imported}>
              <Show when={inboxSources()?.watchEnabled}>
                <A href="/sync?tab=bank" class="flex items-center gap-3 rounded-lg bg-primary/10 text-primary hover:bg-primary/15 p-4 mb-3">
                  <SourceIcon source="bank" class="size-5" /> Import bank statements <IconChevronRight class="size-5 ml-auto" />
                </A>
              </Show>
              <A href="/sync/inbox/new" class="flex items-center gap-3 rounded-lg bg-primary/10 text-primary hover:bg-primary/15 p-4 mb-5">
                <IconAdd class="size-5" /> Add watched folder <IconChevronRight class="size-5 ml-auto" />
              </A>
            </Show>
            {/* Registered sources with no saved settings; the scheduler has no card for them. */}
            <Show when={notSetUp().length > 0 || (syncSourcesQuery.isError && !syncSourcesQuery.data)}>
              <div class="mb-8">
                <h3 id="sync-not-set-up" class="flex items-center gap-2 mb-4">
                  <span class="text-xs font-medium text-muted-foreground uppercase tracking-wider">Not set up</span>
                  <span class="h-px flex-1 bg-border" />
                </h3>
                <Show
                  when={notSetUp().length > 0}
                  fallback={
                    <p class="text-sm text-muted-foreground">
                      Couldn't load the sources that are not set up.{" "}
                      <button type="button" class="text-primary hover:underline" onClick={() => void syncSourcesQuery.refetch()}>
                        Retry
                      </button>
                    </p>
                  }
                >
                  <ul aria-labelledby="sync-not-set-up" class="rounded-lg bg-card divide-y divide-border">
                    <For each={notSetUp()}>
                      {(source) => (
                        <li>
                          <A
                            href={`/sync/${encodeURIComponent(source.name)}?tab=settings`}
                            class="flex items-center gap-3 rounded-lg px-4 py-3 text-sm text-inherit no-underline hover:bg-accent"
                          >
                            <SourceIcon source={source.name} class="size-6 shrink-0" style={{ color: getSourceColorValue(source.name) }} />
                            <span class="min-w-0 flex-1">
                              <span class="font-medium">{sourceLabel(source.name)}</span>
                              <span class="block text-xs text-muted-foreground">{source.description}</span>
                            </span>
                            <IconChevronRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          </A>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            </Show>

          </Match>
          <Match when={true}>
            <header class="flex justify-between items-center mb-3">
              <h2 class="font-display text-[27px] font-medium tracking-tight">Sync</h2>
              <button type="button" onClick={() => go("add")} class="inline-flex items-center gap-1.5 rounded-lg py-2 px-3 text-primary bg-primary/10 hover:bg-primary/20 font-medium">
                <IconAdd class="size-4" /> Add source
              </button>
            </header>
            <nav aria-label="Sync sections" class="flex gap-6 border-b border-border mb-3">
              <For each={["Sources", "Activity", "Service"]}>{name => (
                <button type="button" aria-current={tab() === name.toLowerCase() ? "page" : undefined}
                  class="py-2.5 border-b-2 border-transparent text-muted-foreground hover:text-foreground font-medium aria-[current=page]:border-primary aria-[current=page]:text-primary"
                  onClick={() => go(name === "Sources" ? undefined : name.toLowerCase())}>{name}</button>
              )}</For>
            </nav>
            <Show when={statusQuery.isError}><p role="alert">Failed to load service status.</p></Show>
            <Show when={tab() === "service" && statusQuery.isPending}><p role="status">Loading service status…</p></Show>
            <Show when={tab() === "sources"}>
              <div class="flex items-center gap-2 text-muted-foreground mb-1">
                <IconSearch class="size-5" />
                <input class="min-w-0 flex-1 py-2 bg-transparent text-foreground placeholder:text-muted-foreground"
                  type="search" aria-label="Find a source" placeholder="Find a source"
                  value={search()} onInput={event => setSearch(event.currentTarget.value)} />
                <Show when={!sourcesIncomplete()}>
                  <span class="text-xs">{matches().length} {matches().length === 1 ? "source" : "sources"}</span>
                </Show>
              </div>
              <Show when={inboxSourcesQuery.isError}><p role="alert">Failed to load inbox sources.</p></Show>
              <Show when={inboxSources()}>{inbox => <InboxSourceNotices inbox={inbox()} />}</Show>
              <Show when={quietImports().length > 0}>
                <div
                  class="mb-6 rounded-lg border border-yellow-400/30 bg-yellow-400/10 p-3 text-sm"
                  title={QUIET_RULE_SUMMARY}
                >
                  <div class={`flex items-center gap-1.5 font-medium ${QUIET_TONE}`}>
                    <IconWarning class="h-4 w-4 shrink-0" aria-hidden="true" />
                    Quiet sources
                  </div>
                  <ul class="mt-1.5 space-y-1">
                    <For each={quietImports()}>
                      {(entry) => (
                        <li class="flex items-center gap-1.5">
                          <SourceIcon source={entry.source} />
                          <span>{sourceLabel(entry.source)}</span>
                          <span class="text-muted-foreground">{describeQuiet(entry)}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>

              <ul aria-label="Sources">
                <For each={matches()} fallback={!sourcesIncomplete() && <li class="py-6 text-muted-foreground">
                  {statusQuery.isPending || inboxSourcesQuery.isPending ? "Loading sources…" : search() ? "No matching sources." :
                    status()?.scheduler.enabled === false ? "No sources configured. The scheduler is off." : "No sources configured."}
                </li>}>{item => <SourceRow item={item} />}</For>
              </ul>
            </Show>
            <Show when={tab() === "service"}>
              <Show when={status()}>{service => (
                <dl class="bg-card px-4 py-1 rounded-xl divide-y divide-border [&>div]:flex [&>div]:justify-between [&>div]:py-3 [&_dd]:text-muted-foreground">
                  <div><dt>Scheduler</dt><dd>{service().scheduler.enabled ? "Running" : "Off"}</dd></div>
                  <div><dt>Inbox watcher</dt><dd>{service().inbox.enabled ? "Running" : "Off"}</dd></div>
                  <div><dt>Queue</dt><dd>{service().queue.length
                    ? `${queuedJobs().length} queued, ${service().queue.filter(job => job.status === "running").length} running` : "Idle"}</dd></div>
                  <div><dt>Uptime</dt><dd>{formatDuration(service().service.uptime * 1000)}</dd></div>
                </dl>
              )}</Show>
            </Show>
            <Show when={tab() === "activity"}>
              {/* Recent Sync History */}
              <div>
                <div class="flex items-center justify-between gap-3 mb-4">
                  <h3 class="text-xs font-medium text-muted-foreground uppercase tracking-wider">Recent Activity</h3>
                  <span class="h-px flex-1 bg-border" />
                  <select
                    aria-label="Filter activity" class="min-w-0 max-w-1/2 px-2 py-1 rounded-md border border-border bg-background text-foreground text-sm"
                    value={historyFilter()}
                    onChange={(e) => setHistoryFilter(e.currentTarget.value)}
                  >
                    <option value="">All sources</option>
                    <For each={historySources()}>
                      {(source) => <option value={source}>{sourceLabel(source)}</option>}
                    </For>
                  </select>
                </div>

                <Show
                  when={!historyQuery.isLoadingError}
                  fallback={
                    <div class="rounded-lg bg-card p-6 text-muted-foreground text-center">
                      Failed to load sync history.
                    </div>
                  }
                >
                  <Show
                    when={filteredActivity().length > 0}
                    fallback={
                      <div class="rounded-lg bg-card p-6 text-muted-foreground text-center">
                        No sync history yet.
                      </div>
                    }
                  >
                    <ul class="divide-y divide-border" aria-label="Recent activity">
                      <For each={filteredActivity()}>{activity => {
                        if (activity.type === "job") {
                          const job = activity.job;
                          return (
                            <li class="flex items-center justify-between gap-3 py-3">
                              <div>
                                <ActivitySourceLabel source={jobSource(job)} linked={job.kind === "sync" && isSyncSource(jobSource(job))} />
                                <p class="pl-6 text-xs text-muted-foreground">{jobActivityLabel(job)} <span>#{job.id}</span> · Queued
                                  {job.notBefore !== job.enqueuedAt && ` until ${formatRelativeTime(timestampToIso(job.notBefore))}`}</p>
                              </div>
                              <span class="shrink-0 text-muted-foreground text-xs">{formatRelativeTime(timestampToIso(job.enqueuedAt))}</span>
                            </li>
                          );
                        }
                        const entry = activity.entry;
                        const state = historyStatusLabel(entry);
                        return (
                          <li class="flex items-center justify-between gap-3 py-3">
                            <div class="min-w-0 break-words">
                              <ActivitySourceLabel source={entry.source} linked={isSyncSource(entry.source)} />
                              <p class="pl-6 text-xs text-muted-foreground">
                                <Show when={entry.finished_at !== null} fallback="Running">
                                  <span class={state.className} title={state.title}>{state.label}</span>
                                  {entry.events_added > 0 && ` · +${entry.events_added} events`}
                                  {entry.duration_ms !== null && ` · ${formatShortDuration(entry.duration_ms)}`}
                                </Show>
                              </p>
                            </div>
                            <span class="shrink-0 text-muted-foreground text-xs">{formatRelativeTime(timestampToIso(entry.started_at))}</span>
                          </li>
                        );
                      }}</For>
                    </ul>
                  </Show>
                </Show>
              </div>
              <Show when={status()?.inbox.sources.length && !historyFilter()}>
                <details class="mt-5 text-muted-foreground">
                  <summary class="cursor-pointer">Inbox history</summary>
                  <For each={status()?.inbox.sources}>{item => (
                    <div class="flex flex-wrap justify-between gap-2 border-b border-border py-3">
                      <div><ActivitySourceLabel source={item.source} linked={false} />
                        <p class="pl-6 text-xs">{item.filesProcessed} files ({formatFileSize(item.totalSize)}) · +{item.totalEvents} events</p>
                      </div>
                      <Show when={item.lastProcessed}>{date => <span class="text-xs">{formatRelativeTime(timestampToIso(date()))}</span>}</Show>
                    </div>
                  )}</For>
                </details>
              </Show>
            </Show>
          </Match>
        </Switch>
      </div>
    </div>
  );
}
