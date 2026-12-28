import type { IndexJob, IndexingStatus } from "@shared/indexing";
import { sourceLabel } from "@shared/sources";
import { A } from "@solidjs/router";
import { createQuery } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import { type AttachmentsStats, fetchIndexingStatus } from "../lib/api";
import { fmt } from "../lib/attachment-description-history";
import { formatShortDuration } from "../lib/format";
import { queryKeys, useAttachmentsStats, useRetryAttachmentDescriptions } from "../lib/queries";
import { ROUTES } from "../lib/routes";
import { IconChat, IconChevronLeft, IconChevronRight, IconDescription, IconImage, IconSearch } from "../ui/icons";
import AttachmentDescriptionHistoryCard from "./AttachmentDescriptionHistoryCard";

const states = {
  off: "Off", "scheduler-off": "Scheduler off", running: "Running", failed: "Last run failed",
  enabled: "On", power: "Waiting for power", network: "Waiting for network", vision: "Waiting for model",
  deferred: "Deferred", invalid: "Check settings", unconfigured: "No model configured",
};

function JobLink(props: { job: IndexJob; source: string }) {
  const problem = () => ["failed", "invalid"].includes(props.job.state);
  return (
    <A href={`/sync/${props.source}?tab=settings`} class="inline-flex items-center gap-1 text-xs hover:text-primary"
      classList={{ "text-destructive": problem(), "text-muted-foreground": !problem() }}>
      <span class="sr-only">{sourceLabel(props.source)} settings · </span>
      {states[props.job.state]} <IconChevronRight class="size-4" aria-hidden />
    </A>
  );
}

function LastRun(props: { job: IndexJob }) {
  return (
    <span class="text-xs text-muted-foreground">
      <Show when={props.job.lastRun} fallback="No run recorded">
        {at => <time datetime={at()}>Last run {new Date(at()).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</time>}
      </Show>
    </span>
  );
}

function Coverage(props: { done: number; label: string; pending: number | null; pendingLabel: string; missing?: number; failed?: number }) {
  const blocked = () => (props.missing ?? 0) + (props.failed ?? 0);
  const total = () => props.done + (props.pending ?? 0) + blocked();
  return (
    <div class="mt-3 space-y-2">
      <Show when={props.pending !== null && total() > 0}>
        <div class="flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
          <div class="bg-primary" style={{ width: `${100 * props.done / total()}%` }} />
          <div class="ml-auto bg-amber-500" style={{ width: `${100 * blocked() / total()}%` }} />
        </div>
      </Show>
      <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
        <span class="font-medium text-foreground">{fmt(props.done)} {props.label}</span>
        <Show when={props.pending !== null}><span>{fmt(props.pending ?? 0)} {props.pendingLabel}</span></Show>
        <Show when={props.missing}>{n => <span class="text-amber-700 dark:text-amber-400">{fmt(n())} missing {n() === 1 ? "file" : "files"}</span>}</Show>
        <Show when={props.failed}>{n => <span>{fmt(n())} {props.missing ? "other " : ""}{n() === 1 ? "failure" : "failures"}</span>}</Show>
      </div>
    </div>
  );
}

function Embeddings(props: { data: IndexingStatus }) {
  const totals = () => props.data.totals;
  const images = () => props.data.imageProgress ?? totals();
  const percent = () => {
    const t = props.data.imageProgress;
    if (!t || !props.data.indexImages) return null;
    const all = t.indexed + t.remaining + t.failed + t.missing;
    return all ? Math.floor(100 * t.indexed / all) + "% indexed" : null;
  };
  return (
    <section aria-labelledby="embeddings">
      <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 id="embeddings" class="font-medium">Search embeddings</h2>
        <JobLink job={props.data.embeddings} source="embeddings" />
      </div>
      <div class="divide-y divide-border rounded-lg border border-border bg-card">
        <div class="p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="flex items-center gap-2 font-medium"><IconSearch class="size-5 text-primary" aria-hidden /> Event text</h3>
            <LastRun job={props.data.embeddings} />
          </div>
          <p class="mt-1 text-muted-foreground">Semantic search uses individual events.</p>
          <div class="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
            <Show when={totals()} fallback={<span>Index totals unavailable</span>}>
              {t => <span class="font-medium text-foreground">{fmt(t().texts)} unique texts indexed</span>}
            </Show>
            <Show when={props.data.remaining !== null}><span>{fmt(props.data.remaining ?? 0)} left at last check</span></Show>
            <Show when={props.data.checked}>{n => <span>{fmt(n())} new {n() === 1 ? "event" : "events"} checked</span>}</Show>
            <Show when={props.data.changed}>{n => <span>{fmt(n())} {n() === 1 ? "edit" : "edits"} checked</span>}</Show>
          </div>
        </div>
        <div class="p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="flex items-center gap-2 font-medium"><IconChat class="size-5 text-primary" aria-hidden /> Conversation windows</h3>
            <span class="text-xs text-muted-foreground">
              <Show keyed when={props.data.windowSource} fallback="Pilot off">{source => sourceLabel(source)}</Show>
            </span>
          </div>
          <p class="mt-1 text-muted-foreground">Groups nearby messages so short replies keep their context.</p>
          <Show when={!!props.data.windowSource && totals()}>{t => <p class="mt-2 text-xs">{fmt(t().windows)} windows indexed</p>}</Show>
          <Show when={props.data.windowProgress}>{progress => (
            <p class="mt-1 text-xs text-muted-foreground">
              {progress().caughtUp ? "Caught up" : "More to process"} · {fmt(progress().pending)} pending conversations, including open sessions
            </p>
          )}</Show>
          <details class="mt-2 text-xs text-muted-foreground">
            <summary class="cursor-pointer text-primary">How messages are grouped</summary>
            <p class="my-2">A reply like “Friday” can be found alongside “When is the car due back?”
              A long pause starts a new group. A change of subject alone doesn’t.</p>
            <A class="text-primary hover:underline" href={ROUTES.EVAL}>Open Evaluations</A>
          </details>
        </div>
        <div class="p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="flex items-center gap-2 font-medium"><IconImage class="size-5 text-primary" aria-hidden /> Image embeddings</h3>
            <span class="text-xs text-muted-foreground">{props.data.indexImages ? percent() : "Off"}</span>
          </div>
          <p class="mt-1 text-muted-foreground">Uses the image itself, even if it has no description.</p>
          <Show when={images()}>{t => (
            <Coverage done={t().indexed} label="indexed" pending={props.data.imageProgress?.remaining ?? null}
              pendingLabel="waiting at last check" missing={t().missing} failed={t().failed} />
          )}</Show>
          <Show when={!props.data.imageProgress && props.data.imagesRemaining !== null}>
            <p class="mt-1 text-xs text-muted-foreground">{fmt(props.data.imagesRemaining ?? 0)} waiting at last check</p>
          </Show>
          <Show when={images()?.missing}>
            <details class="mt-3 text-xs text-muted-foreground">
              <summary class="cursor-pointer">About missing files</summary>
              <p class="mt-2">Timeline couldn’t find these images in media storage when it tried to index them. Later runs skip recorded failures.</p>
            </details>
          </Show>
        </div>
      </div>
    </section>
  );
}

function DescriptionFailures(props: { missing: number; failed: number }) {
  const retry = useRetryAttachmentDescriptions();
  const reason = () => {
    if (!props.failed) return "Timeline couldn’t find these files in media storage.";
    if (!props.missing) return "The model couldn’t read or describe these images.";
    return "Some files are missing, and the model couldn’t describe the other images.";
  };
  return (
    <Show when={props.missing + props.failed > 0} fallback={
      <Show when={retry.isSuccess}>
        <p role="status" class="mt-2 text-xs text-muted-foreground">The skipped images are back in the queue.</p>
      </Show>
    }>
      <div class="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
        <p class="text-muted-foreground">{reason()} Timeline will try them again later.</p>
        <button type="button" class="text-primary hover:underline disabled:no-underline disabled:opacity-60"
          disabled={retry.isPending} onClick={() => retry.mutate()}>
          {retry.isPending ? "Retrying…" : "Retry"}
        </button>
      </div>
      <Show when={retry.isError}><p role="alert" class="mt-1 text-xs text-destructive">Couldn’t retry these images.</p></Show>
    </Show>
  );
}

function Descriptions(props: { stats: AttachmentsStats | undefined; status: IndexingStatus | undefined }) {
  const [history, setHistory] = createSignal(false);
  return (
    <section aria-labelledby="exports">
      <h2 id="exports" class="mb-2 font-medium">Conversation exports</h2>
      <div class="rounded-lg border border-border bg-card p-4">
        <div class="flex items-center justify-between gap-2">
          <h3 class="flex items-center gap-2 font-medium"><IconDescription class="size-5 text-primary" aria-hidden /> Image descriptions</h3>
          <Show when={props.status}>{s => <JobLink job={s().descriptions} source="attachment-descriptions" />}</Show>
        </div>
        <p class="mt-1 text-muted-foreground">Adds a written description when you export a chat.</p>
        <Show when={props.stats}>{stats => <>
          <Coverage done={stats().describedHashes} label="described" pending={stats().needingDescription} pendingLabel="waiting"
            missing={stats().descriptionFailures.missing} failed={stats().descriptionFailures.failed} />
          <DescriptionFailures {...stats().descriptionFailures} />
        </>}</Show>
        <div class="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <button type="button" class="inline-flex items-center gap-1 text-primary hover:underline"
            aria-expanded={history()} onClick={() => setHistory(!history())}>
            History and estimated time <IconChevronRight class="size-4" classList={{ "rotate-90": history() }} aria-hidden />
          </button>
          <Show when={props.status}>{s => <LastRun job={s().descriptions} />}</Show>
        </div>
        <Show when={history()}>
          <div class="mt-4 space-y-3 border-t border-border pt-3 text-xs text-muted-foreground">
            <Show when={props.stats}>{stats => <>
              <Show when={props.status}>{status => (
                <Show when={stats().needingDescription > 0 && status().msPerDescription}
                  fallback={<p>{stats().needingDescription ? "No batch speed recorded."
                    : stats().describedHashes < stats().descriptionEligibleHashes ? "No images waiting." : "All eligible images described."}</p>}>
                  {rate => <p>About <strong class="text-foreground">{formatShortDuration(rate() * stats().needingDescription)}</strong> of processing left at the last successful batch’s speed, excluding pauses.</p>}
                </Show>
              )}</Show>
              <p>{fmt(stats().descriptionEligibleHashes)} eligible files. Descriptions and embeddings use different eligibility rules.</p>
              <For each={stats().byModel}>{model => <div class="flex justify-between gap-3"><span class="break-all">{model.model}</span> {fmt(model.count)}</div>}</For>
            </>}</Show>
            <AttachmentDescriptionHistoryCard />
          </div>
        </Show>
      </div>
      <Show when={props.stats}>{stats => (
        <details class="mt-6 rounded-lg border border-border bg-card p-4">
          <summary class="cursor-pointer font-medium">Attachment storage</summary>
          <dl class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <For each={Object.entries({ Total: stats().total, "Unique files": stats().distinctHashes, ...stats().byStatus })}>
              {pair => <div><dt class="text-xs capitalize text-muted-foreground">{pair[0]}</dt><dd class="tabular-nums">{fmt(pair[1])}</dd></div>}
            </For>
          </dl>
        </details>
      )}</Show>
    </section>
  );
}

export default function IndexingView() {
  const query = createQuery(() => ({
    queryKey: queryKeys.indexingStatus(),
    queryFn: ({ signal }) => fetchIndexingStatus(signal),
    retry: false,
  }));
  const stats = useAttachmentsStats();
  const status = () => query.isPending || query.isLoadingError ? undefined : query.data;
  return (
    <div class="h-full overflow-auto">
      <div class="mx-auto max-w-3xl space-y-6 px-4 pt-6 pb-12 text-sm">
        <A href={ROUTES.SETTINGS} class="inline-flex items-center gap-1 text-primary hover:underline">
          <IconChevronLeft class="size-4" aria-hidden /> Settings
        </A>
        <h1 class="font-display text-2xl font-medium">Indexing</h1>
        <Show when={query.isPending}><p>Loading indexing status…</p></Show>
        <Show when={query.isError}><p role="alert">Couldn’t load indexing status.</p></Show>
        <Show when={status()}>{data => <Embeddings data={data()} />}</Show>
        <Show when={stats.isPending}><p>Loading attachment counts…</p></Show>
        <Show when={stats.isError}><p role="alert">Couldn’t load attachment counts.</p></Show>
        <Descriptions stats={stats.isPending || stats.isLoadingError ? undefined : stats.data} status={status()} />
      </div>
    </div>
  );
}
