import { A, useBeforeLeave } from "@solidjs/router";
import { useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { isJobTerminal, listJobs, waitForJob } from "../../lib/api";
import { dateActivityQueryKey } from "../../lib/dateActivityQueries";
import { formatFileSize } from "../../lib/format";
import { invalidateTimelineEventQueries, useInboxAccounts, useInboxSources, useSaveInboxSource, useUploadInboxFile } from "../../lib/queries";
import { buildTimelineUrl } from "../../lib/routes";
import { getSourceColorStyle } from "../../lib/source-styles";
import { summarizeInboxJob } from "../../lib/sync-jobs";
import { IconArrowForward, IconAttachFile, IconCheck, IconChevronLeft, IconChevronRight, IconCloudUpload, IconSync } from "../../ui/icons";
import SourceIcon from "../SourceIcon";

const choices = [
  { parser: "spotify-history", source: "spotify", title: "Spotify", detail: "Extended streaming history", format: "ZIP",
    help: "Choose the Extended Streaming History ZIP from Spotify. Leave it zipped." },
  { parser: "google-timeline", source: "google-location", title: "Google Timeline", detail: "Places and journeys", format: "JSON",
    help: "Choose the Timeline JSON file exported from your phone." },
  { parser: "sms-backup-restore", source: "phone", title: "SMS Backup & Restore", detail: "Messages and calls", format: "XML",
    help: "Choose an XML backup of your calls or messages." },
];

type Choice = typeof choices[number];
const heading = "font-display text-3xl font-medium";
const primary = "inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50";
const link = "inline-flex items-center gap-1 text-primary hover:underline";

function Badge(props: { source: string }) {
  return (
    <span class="source-icon relative grid size-10 shrink-0 place-items-center rounded-full" style={getSourceColorStyle(props.source)}>
      <SourceIcon source={props.source} class="size-5" />
    </span>
  );
}

export default function FirstImport(props: { onActive: (active: boolean) => void }) {
  const [choice, setChoice] = createSignal<Choice>();
  function choose(item?: Choice) {
    setChoice(item);
    if (!item) props.onActive(false);
  }
  return (
    <section class="mx-auto max-w-[38rem] py-6 sm:py-10">
      <Show when={choice()} keyed fallback={
        <>
          <div class="flex justify-between gap-4">
            <div>
              <h2 class={heading}>Start your timeline</h2>
              <p class="mt-1 text-muted-foreground">Pick an export to see your first events.</p>
            </div>
            <svg class="hidden w-36 text-primary sm:block" aria-hidden="true" viewBox="0 0 144 68" fill="none">
              <path d="M2 49 C40 56 37 5 75 27 S117 56 142 10" stroke="currentColor" stroke-opacity=".38" stroke-width="1.6" stroke-dasharray="3 4" />
              <g class="stroke-background" stroke-width="3">
                <circle cx="22" cy="46" r="6" class="fill-sky-400" />
                <circle cx="62" cy="23" r="8" fill="currentColor" />
                <circle cx="106" cy="43" r="6" class="fill-emerald-400" />
              </g>
              <path fill="currentColor" d="M124 4q1 9 9 10-8 1-9 10-1-9-9-10 8-1 9-10Z" />
            </svg>
          </div>
          <div class="relative my-6 space-y-3 before:absolute before:inset-y-9 before:left-5 before:w-px before:bg-border">
            <For each={choices}>{item => (
              <button type="button" class="group flex w-full items-center gap-3 text-left" onClick={() => choose(item)}>
                <Badge source={item.source} />
                <span class="flex flex-1 items-center gap-2 rounded-lg bg-card p-4 group-hover:bg-accent">
                  <span class="flex-1">
                    <span class="block font-medium">{item.title}</span>
                    <span class="block text-sm text-muted-foreground">{item.detail}</span>
                  </span>
                  <span class="font-mono text-xs text-muted-foreground">{item.format}</span>
                  <IconChevronRight class="size-5 text-muted-foreground" />
                </span>
              </button>
            )}</For>
          </div>
          <div class="flex flex-wrap gap-x-6 gap-y-3 text-sm sm:ml-[3.25rem]">
            <A class={link} href="/sync/inbox/new">Other imports <IconArrowForward /></A>
            <A class={link} href="/sync?tab=add"><IconSync /> Connect a service</A>
          </div>
        </>
      }>
        {item => <ImportForm item={item} back={() => choose()} onActive={props.onActive} />}
      </Show>
    </section>
  );
}

// Wait for the worker to reload and finish the empty scan. Otherwise it
// can pick up the upload before the job whose result we display.
async function waitForScan(source: string, signal: AbortSignal) {
  for (let attempt = 0; attempt < 60; attempt++) {
    signal.throwIfAborted();
    const { jobs } = await listJobs({ kind: "inbox-process", source, limit: 1 });
    const scan = jobs[0];
    if (scan) {
      if (!isJobTerminal(scan)) await waitForJob(scan.id, { signal });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error("The folder isn’t ready yet. Check the source in Sync before retrying.");
}

function importedDay(event: unknown) {
  if (event && typeof event === "object" && "date" in event && typeof event.date === "string" &&
      "id" in event && typeof event.id === "number") {
    return { date: event.date, eventId: event.id };
  }
}

function ImportForm(props: { item: Choice; back: () => void; onActive: (active: boolean) => void }) {

  const client = useQueryClient();
  const inbox = useInboxSources();
  const accounts = useInboxAccounts(() => props.item.parser);
  const save = useSaveInboxSource();
  const upload = useUploadInboxFile();
  const controller = new AbortController();
  const { signal } = controller;
  onCleanup(() => controller.abort());
  const [label, setLabel] = createSignal<string>();
  const account = () => label() ?? accounts.data?.[0] ?? "personal";
  const [file, setFile] = createSignal<File>();
  const [source, setSource] = createSignal<{ name: string; updatedAt: string }>();
  let scanned = false;
  const [busy, setBusy] = createSignal(false);
  let uploaded = false;
  useBeforeLeave(event => {
    if (!busy() || event.defaultPrevented) return;
    event.preventDefault();
    if (window.confirm(uploaded
      ? "Leave before the import finishes? You can check its progress in Sync."
      : "Leave before the upload finishes? The folder may already be saved in Sync.")) event.retry(true);
  });
  createEffect(() => {
    if (!busy()) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    onCleanup(() => window.removeEventListener("beforeunload", warn));
  });
  const [error, setError] = createSignal("");
  const [added, setAdded] = createSignal(0);
  const [latest, setLatest] = createSignal<{ date: string; eventId: number }>();
  const extension = `.${props.item.format.toLowerCase()}`;
  const ready = () => inbox.data?.imported && inbox.data.watchEnabled && !inbox.data.reloadError;

  function select(files: FileList) {
    if (busy() || !files.length) return;
    const first = files[0];
    setFile(undefined);
    if (files.length !== 1 || !first.size || !first.name.toLowerCase().endsWith(extension)) {
      setError(`Choose one non-empty ${props.item.format} file.`);
    } else if (first.name.startsWith(".") || first.name.includes("..")) {
      setError("Rename the file to remove leading or repeated dots.");
    } else if (first.size >= 128 * 1024 * 1024) {
      setError("For files of 128 MiB or more, set up a watched folder in Sync.");
    } else {
      setError("");
      // The watcher's glob matches extensions case-sensitively on Linux.
      setFile(first.name.endsWith(extension) ? first : new File([first], first.name.slice(0, -extension.length) + extension, { type: first.type }));
    }
  }

  async function prepareSource() {
    const settings = inbox.data;
    if (!settings || !ready()) throw new Error("Uploads are unavailable.");
    let saved = source();
    if (!saved) {
      const existing = new Set(settings.sources.map(s => s.name));
      let name = props.item.parser;
      for (let n = 2; existing.has(name); n++) name = `${props.item.parser}-${n}`;
      // Never point an automatic scan at a pre-existing folder of exports.
      const suffix = crypto.getRandomValues(new Uint32Array(2)).join("-");
      setLabel(account().trim());
      const row = await save.mutateAsync({ name, fields: {
        type: "local", local: `${name}-${suffix}`, parser: props.item.parser, account: account(), enabled: true,
      } });
      if (!row.updatedAt) throw new Error("Missing saved source version");
      saved = { name, updatedAt: row.updatedAt };
      setSource(saved);
    }
    if (!scanned) {
      await waitForScan(saved.name, signal);
      scanned = true;
    }
    return saved;
  }

  async function submit() {
    const selected = file();
    if (busy() || !selected || !account().trim()) return;
    props.onActive(true);
    setBusy(true);
    uploaded = false;
    setError("");
    try {
      const saved = await prepareSource();
      signal.throwIfAborted();
      const result = await upload.mutateAsync({ source: saved.name, file: selected, expectedUpdatedAt: saved.updatedAt });
      if (!result.success || !result.jobId) throw new Error(result.message);
      uploaded = true;
      const job = await waitForJob(result.jobId, { signal });
      signal.throwIfAborted();
      const summary = summarizeInboxJob(job);
      const count = job.result?.eventsAdded;
      if (typeof count !== "number" || count <= 0) {
        throw new Error(summary.success ? "No new events found. Check the export and try another file." : summary.message);
      }
      if (!summary.success) setError(summary.message);
      setAdded(count);
      invalidateTimelineEventQueries(client);
      void client.invalidateQueries({ queryKey: dateActivityQueryKey() });
      setLatest(importedDay(job.result?.latestEvent));
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : "Import failed. Check Sync for details.");
    } finally {
      setBusy(false);
      if (!signal.aborted && !added()) props.onActive(false);
    }
  }

  return (
    <Switch>
      <Match when={busy()}>
        <div role="status">
          <h2 class={heading}>Importing {props.item.title}…</h2>
          <progress class="mt-5 w-full accent-primary" />
        </div>
      </Match>
      <Match when={added()}>
        <p class="mb-2 flex items-center gap-1 text-sm text-emerald-500"><IconCheck /> {error() ? "Review import" : "Import complete"}</p>
        <h2 class={heading}>{added().toLocaleString()} {added() === 1 ? "event" : "events"} added</h2>
        <p class="mt-1 text-muted-foreground">{props.item.title}</p>
        <Show when={error()}><p role="alert">{error()}</p></Show>
        <div class="mt-6 flex flex-wrap items-center gap-5">
          <Show when={latest()} fallback={<button type="button" class={primary} onClick={props.back}>View timeline</button>}>
            {/* Reload the shell too, so its archive totals and source list reflect the first import. */}
            {day => <a class={primary} rel="external" href={buildTimelineUrl(day())}>
              View {new Date(day().date + "T12:00:00Z").toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" })} <IconArrowForward />
            </a>}
          </Show>
          <A class={link} href={`/sync?import=${source()?.name}`}>Import another file</A>
        </div>
      </Match>
      <Match when={true}>
        <button type="button" class={`${link} mb-5 text-sm`} onClick={props.back}><IconChevronLeft /> Back</button>
        <div class="flex items-center gap-3"><Badge source={props.item.source} /><h2 class={heading}>Import {props.item.title}</h2></div>
        <p class="mt-3 text-muted-foreground">{props.item.help}</p>
        <Show when={!inbox.isPending && !accounts.isPending} fallback={<p role="status">Loading…</p>}>
          <Show when={!inbox.isLoadingError && !accounts.isLoadingError && ready()} fallback={
            <p class="mt-5">Uploads are unavailable. Check your sources in <A class={link} href="/sync">Sync</A>.</p>
          }>
            <form onSubmit={e => { e.preventDefault(); void submit(); }}>
              <label class="relative my-5 flex cursor-pointer items-center gap-3 rounded-lg border border-dashed border-border p-5 text-primary hover:bg-card focus-within:ring-2"
                onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (e.dataTransfer) select(e.dataTransfer.files); }}>
                <input type="file" accept={extension} aria-label="File to upload" class="sr-only"
                  onChange={e => { if (e.currentTarget.files) select(e.currentTarget.files); e.currentTarget.value = ""; }} />
                <Show when={file()} fallback={<span class="mx-auto flex items-center gap-2"><IconCloudUpload /> Choose file</span>}>
                  {selected => <>
                    <IconAttachFile class="shrink-0" />
                    <span class="min-w-0 flex-1 break-all text-foreground">{selected().name}
                      <span class="block text-sm text-muted-foreground">{formatFileSize(selected().size)}</span>
                    </span>
                    Change
                  </>}
                </Show>
              </label>
              <label class="block text-sm font-medium">Account label
                <input class="mt-1 block w-full rounded-lg border border-border bg-card px-3 py-2 text-base"
                  autocomplete="off" disabled={!!source()} value={account()} onInput={e => setLabel(e.currentTarget.value)} />
              </label>
              <p class="mt-2 text-sm text-muted-foreground">
                {props.item.source === "spotify" ? "If you use Spotify sync, use its exact account label to avoid duplicate plays." : "Use the same label for future exports from this account."} You can’t change it after import.
              </p>
              <Show when={error()}><p class="mt-3 text-sm text-destructive" role="alert">{error()} <A href="/sync" class={link}>Open Sync</A></p></Show>
              <div class="mt-6 flex flex-wrap items-center gap-4">
                <button type="submit" class={primary} disabled={!file() || !account().trim()}>Import file <IconArrowForward /></button>
                <span class="text-sm text-muted-foreground">{source() ? "Source saved in Sync" : "Saves this source in Sync"}</span>
              </div>
            </form>
          </Show>
        </Show>
      </Match>
    </Switch>
  );
}
