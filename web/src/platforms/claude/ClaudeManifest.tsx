import { canonicalPart, type ClaudePart, completeParts, isDownloadLink, linkLifetimeMs } from "@platforms/claude/shared/parts";
import { createSignal, For, onCleanup, Show } from "solid-js";

import { ApiError, collectClaudeExport, type UploadInboxResponse } from "../../lib/api";

class ManifestError extends Error {}

function manifestRows(value: unknown) {
  const invalid = new ManifestError("Choose the original Claude export JSON with its download links.");
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== "1.0"
    || !("created_at" in value) || typeof value.created_at !== "string" || !Number.isFinite(Date.parse(value.created_at))
    || !("data_files" in value) || !Array.isArray(value.data_files)
    || !("total_files" in value) || value.total_files !== value.data_files.length) throw invalid;
  return { rows: value.data_files, expires: Date.parse(value.created_at) + linkLifetimeMs };
}

function readManifest(value: unknown) {
  const { rows, expires } = manifestRows(value);
  const parts: ClaudePart[] = [];
  const skipped = new Set<string>();
  const links = new Set<string>();
  for (const row of rows) {
    if (typeof row?.category !== "string" || !/^[a-z_]+$/.test(row.category) || !Number.isInteger(row.part)
      || row.part < 0 || row.part > 999 || row.filename !== `${row.category}-${String(row.part).padStart(3, "0")}.zip`) throw new ManifestError("Invalid Claude export part.");
    if (!canonicalPart(row.filename)) {
      skipped.add(row.category);
      continue;
    }
    const url = row.export_url;
    if (!isDownloadLink(url)) throw new ManifestError(`Invalid Claude download link for ${row.filename}.`);
    if (links.has(url)) throw new ManifestError(`Duplicate Claude download link for ${row.filename}.`);
    links.add(url);
    parts.push({ filename: row.filename, url });
  }
  if (!parts.length) throw new ManifestError("This export contains no conversations, projects or memories.");
  if (!completeParts(parts.map(part => part.filename))) throw new ManifestError("The manifest has missing or duplicate parts.");
  return { parts, skipped: [...skipped], expires };
}

export default function ClaudeManifest(props: {
  file: File;
  busy: boolean;
  clearMessage: () => void;
  bindDrop: (handler: ((files: FileList) => void) | undefined) => void;
  destination?: { name: string; account: string | null };
  collecting: (busy: boolean) => void;
  finish: (result: UploadInboxResponse) => void;
  upload: (batch: { files: File[]; expected: string[] }) => void;
}) {
  const [manifest, setManifest] = createSignal<ReturnType<typeof readManifest>>();
  const [error, setError] = createSignal("");
  const [files, setFiles] = createSignal(new Map<string, File>());
  const [opened, setOpened] = createSignal(new Set<string>());
  const [verified, setVerified] = createSignal(0);
  const [progress, setProgress] = createSignal<number>();
  let controller: AbortController | undefined;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    props.bindDrop(undefined);
    controller?.abort();
    if (controller) props.collecting(false);
  });

  async function collect() {
    const target = props.destination;
    const data = manifest();
    if (!target?.account || !data || props.busy || opened().size || files().size) return;
    if (Date.now() >= data.expires) {
      setError("These links have expired. Use downloaded ZIPs or request a fresh export.");
      return;
    }
    props.clearMessage();
    setError("");
    controller = new AbortController();
    props.collecting(true);
    setProgress(-1);
    try {
      const result = await collectClaudeExport({
        source: target.name, account: target.account, parts: data.parts, expires: data.expires,
      }, controller.signal, index => {
        setProgress(index);
        setVerified(index);
        const part = data.parts[index];
        if (part) setOpened(previous => new Set(previous).add(part.filename));
      });
      if (!disposed) props.finish(result);
    } catch (cause) {
      if (!disposed) setError(controller.signal.aborted
        ? "Stopped. A download already open on the Mac may still finish. Select the ZIPs from Downloads."
        : cause instanceof ApiError ? cause.message
        : "Download interrupted. Check the Mac’s Downloads folder before opening any link again.");
    } finally {
      controller.abort();
      controller = undefined;
      if (!disposed) {
        props.collecting(false);
        setProgress(undefined);
      }
    }
  }

  async function load() {
    try {
      if (props.file.size > 2 * 1024 * 1024) throw new ManifestError("The manifest exceeds 2 MB.");
      const data = await props.file.text();
      if (!disposed) setManifest(readManifest(JSON.parse(data)));
    } catch (cause) {
      if (!disposed) setError(cause instanceof ManifestError ? cause.message : "Could not read the Claude export JSON.");
    }
  }
  props.bindDrop(select);
  void load();

  function select(incoming: FileList) {
    if (!incoming.length || !manifest() || props.busy) return;
    props.clearMessage();
    const next = new Map<string, File>();
    setError("");
    for (const file of Array.from(incoming)) {
      const name = canonicalPart(file.name);
      if (!name || !manifest()?.parts.some(part => part.filename === name) || !file.size) {
        setError("Select only the completed ZIPs listed above.");
        return;
      }
      if (next.has(name)) {
        setError(`Choose just one copy of ${name}.`);
        return;
      }
      next.set(name, file);
    }
    setFiles(previous => new Map([...previous, ...next]));
  }

  function remove(name: string) {
    const next = new Map(files());
    next.delete(name);
    setFiles(next);
    props.clearMessage();
    setError("");
  }

  function download(part: ClaudePart, expires: number) {
    if (Date.now() >= expires) {
      setError("These links have expired. Use downloaded ZIPs or request a fresh export.");
      return;
    }
    setError("");
    setOpened(previous => new Set(previous).add(part.filename));
    const link = document.createElement("a");
    link.href = part.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.referrerPolicy = "no-referrer";
    link.click();
  }

  const missingDownloads = () => manifest()?.parts.filter((part, index) =>
    index >= verified() && !files().has(part.filename));
  const offerAutomatic = () => props.destination && !files().size && !opened().size;
  return (
    <div class="mt-3 space-y-4 text-sm">
      <Show when={manifest()}>{data => (
        <>
          <ul class="divide-y divide-border">
            <For each={data().parts}>{(part, index) => (
              <li class="flex flex-wrap items-center justify-between gap-2 py-3">
                <span>{part.filename}</span>
                <Show when={files().has(part.filename)} fallback={
                  <span class="text-muted-foreground">
                    {index() < verified() ? (progress() === undefined ? "Select from Downloads" : "Verified") :
                      index() === progress() ? "Downloading…" :
                      progress() !== undefined ? "Waiting" : opened().has(part.filename) ? "Opened" : "1 ZIP"}
                  </span>
                }>
                  <button type="button" disabled={props.busy} aria-label={`Remove ${part.filename}`}
                    class="text-primary enabled:hover:underline" onClick={() => remove(part.filename)}>Selected · Remove</button>
                </Show>
              </li>
            )}</For>
          </ul>
          <Show when={progress() !== undefined}>
            <div class="flex items-center justify-between gap-2">
              <span role="status">{progress() === -1 ? "Starting on Mac…" : progress() === data().parts.length
                ? "Preparing import…" : `Downloading ${(progress() ?? 0) + 1} of ${data().parts.length} on Mac…`}</span>
              <Show when={progress() !== data().parts.length}>
                <button type="button" class="text-primary hover:underline" onClick={() => controller?.abort()}>Stop</button>
              </Show>
            </div>
          </Show>
          <Show when={progress() === undefined}>
            <Show when={offerAutomatic()}>
              <p class="text-muted-foreground">Timeline will send these links to your Mac. Sign in to Claude in its default browser and keep Sync open. The ZIPs stay in Downloads. Download only this export.</p>
            </Show>
            <div class="flex flex-wrap items-center gap-3">
              <Show when={offerAutomatic()}>
                <button type="button" disabled={props.busy} onClick={collect}
                  class="rounded-lg bg-primary px-4 py-2 text-primary-foreground enabled:hover:bg-primary/90 disabled:opacity-50">
                  Download and import
                </button>
              </Show>
              <label class="relative cursor-pointer rounded-md text-primary hover:underline py-2 focus-within:ring-2 focus-within:ring-primary"
                classList={{ "w-full border border-dashed border-primary/50 bg-primary/5 py-4 text-center": !offerAutomatic() }}>
                {offerAutomatic() ? "Select ZIPs instead" : "Select or drop ZIPs"}
                <input class="sr-only" type="file" accept=".zip" multiple disabled={props.busy} onChange={event => {
                  const input = event.currentTarget;
                  if (input.files) select(input.files);
                  input.value = "";
                }} />
              </label>
              <Show when={!offerAutomatic()}>
                <button type="button" class="px-4 py-2 rounded-lg bg-primary text-primary-foreground enabled:hover:bg-primary/90 disabled:opacity-50"
                  disabled={props.busy || files().size !== data().parts.length}
                  onClick={() => props.upload({ files: [...files().values()], expected: data().parts.map(part => part.filename) })}>
                  {props.busy ? "Uploading…" : "Import ZIPs"}
                </button>
                <span role="status" class="text-muted-foreground">{files().size} of {data().parts.length} selected</span>
              </Show>
            </div>
            <Show when={missingDownloads()?.length}>
              <details open={!offerAutomatic()} class="text-muted-foreground">
                <summary class="cursor-pointer">Download parts manually</summary>
                <p class="py-2">Check Downloads first. Links expire within 24 hours and may work only once. Select all listed ZIPs from the same export.</p>
                <For each={missingDownloads()}>{part => (
                  <div class="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>{part.filename}</span>
                    <button type="button" class="text-primary enabled:hover:underline disabled:text-muted-foreground"
                      aria-label={`${opened().has(part.filename) ? "Retry download" : "Download"} ${part.filename}`} disabled={props.busy}
                      onClick={() => download(part, data().expires)}>
                      {opened().has(part.filename) ? "Retry download" : "Download"}
                    </button>
                  </div>
                )}</For>
              </details>
            </Show>
          </Show>
          <Show when={data().skipped.length}>
            <details class="text-muted-foreground break-words">
              <summary class="cursor-pointer">{data().skipped.length} {data().skipped.length === 1 ? "category" : "categories"} skipped</summary>
              <p class="mt-2">{data().skipped.join(", ")}</p>
            </details>
          </Show>
        </>
      )}</Show>
      <Show when={error()}><p role="alert" class="text-destructive">{error()}</p></Show>
    </div>
  );
}
