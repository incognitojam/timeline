import { canImportClaudeBatch, canonicalPart, completeParts } from "@platforms/claude/shared/parts";
import { createSignal, For, onCleanup, Show } from "solid-js";
import { type InboxSourceInfo, type InboxUpload, type Job, type UploadInboxResponse, waitForJob } from "../lib/api";
import { formatFileSize, formatRelativeTime } from "../lib/format";
import { useUploadInboxFile } from "../lib/queries";
import { getSourceColorValue } from "../lib/source-styles";
import ClaudeDownloadCheck from "../platforms/claude/ClaudeDownloadCheck";
import ClaudeManifest from "../platforms/claude/ClaudeManifest";
import { IconAttachFile, IconCheck, IconChevronLeft, IconCloudUpload } from "../ui/icons";
import SourceIcon from "./SourceIcon";

function summarizeInboxJob(job: Job): { message: string; success: boolean } {
  if (job.status === "succeeded") {
    const result = job.result ?? {};
    const filesProcessed =
      typeof result.filesProcessed === "number" ? result.filesProcessed : 0;
    const eventsAdded = typeof result.eventsAdded === "number" ? result.eventsAdded : 0;
    const errors = Array.isArray(result.errors) ? (result.errors as string[]) : [];

    const summary = `Processed ${filesProcessed} ${filesProcessed === 1 ? "file" : "files"}, +${eventsAdded} ${eventsAdded === 1 ? "event" : "events"}`;
    if (errors.length > 0) {
      return {
        success: false,
        message: `${summary}. ${errors.length} ${errors.length === 1 ? "error" : "errors"}. ${errors[0]}`,
      };
    }

    return {
      success: true,
      message: filesProcessed > 0 ? summary : "Processing complete (no new files)",
    };
  }
  if (job.status === "cancelled") {
    return { success: false, message: "Processing was cancelled" };
  }
  return { success: false, message: job.error ?? "Processing failed" };
}

export default function InboxImport(props: {
  source: InboxSourceInfo;
  label: string;
  icon: string;
  automatic: boolean;
  lastImport?: string;
  back: () => void;
  activity: () => void;
  refresh: () => Promise<void>;
}) {
  const uploadInboxFileMutation = useUploadInboxFile();
  const [selection, setSelection] = createSignal<InboxUpload>();
  const [manifest, setManifest] = createSignal<File>();
  const [complete, setComplete] = createSignal(false);
  const [uploadMessage, setUploadMessage] = createSignal<{ message: string; success: boolean } | null>(null);
  const [collecting, setCollecting] = createSignal(false);
  const uploadBusy = () => collecting() || uploadInboxFileMutation.isPending;
  const claude = () => props.source.parser === "claude";
  const batch = () => canImportClaudeBatch(props.source);
  const automatic = () => props.automatic && batch();
  const title = () => claude() ? "Import Claude export" : `Import ${props.label}`;
  let uploadJobAbort: AbortController | undefined;
  let disposed = false;
  let selectParts: ((files: FileList) => void) | undefined;
  onCleanup(() => {
    disposed = true;
    uploadJobAbort?.abort();
  });

  function trackUploadJob(jobId: number): void {
    // Cancel any previous tracker so its update doesn't clobber this one.
    uploadJobAbort?.abort();
    const controller = new AbortController();
    uploadJobAbort = controller;

    void (async () => {
      try {
        const finalJob = await waitForJob(jobId, { intervalMs: 1000, signal: controller.signal });
        if (controller.signal.aborted) return;
        const summary = summarizeInboxJob(finalJob);
        setUploadMessage(summary);
        setComplete(summary.success);
        await props.refresh();
      } catch {
        if (controller.signal.aborted) return;
        setUploadMessage({ message: "Lost track of job — refresh to see result", success: false });
      } finally {
        if (uploadJobAbort === controller) uploadJobAbort = undefined;
      }
    })();
  }

  function resetUpload() {
    uploadJobAbort?.abort();
    setComplete(false);
    setUploadMessage(null);
    setSelection(undefined);
    setManifest(undefined);
  }

  function select(files: FileList) {
    if (!files.length || uploadBusy()) return;
    resetUpload();
    const first = files[0];
    if (files.length === 1) {
      if (claude() && !first.name.toLowerCase().endsWith(".zip")) setManifest(first);
      else setSelection(first);
      return;
    }
    const parts = Array.from(files);
    const expected = parts.map(file => canonicalPart(file.name) ?? "");
    if (!batch() || !completeParts(expected) || parts.some(file => !file.size)) {
      setUploadMessage({ success: false, message: batch()
        ? "Choose one JSON or a complete set of conversations, projects and memories ZIPs from one export."
        : "Choose one file at a time." });
      return;
    }
    setSelection({ files: parts, expected });
  }

  async function handleUpload(file: InboxUpload | undefined) {
    const source = props.source.name;
    if (!file || uploadBusy()) return;

    uploadJobAbort?.abort();
    setUploadMessage({ message: "Uploading...", success: true });

    let result: Awaited<ReturnType<typeof uploadInboxFileMutation.mutateAsync>>;
    try {
      result = await uploadInboxFileMutation.mutateAsync({ file, source });
    } catch {
      setUploadMessage({ message: "Upload failed", success: false });
      return;
    }

    if (!disposed) finishUpload(result);
  }

  function finishUpload(result: UploadInboxResponse) {
    if (!result.success) {
      setUploadMessage({ message: result.message, success: false });
      return;
    }

    resetUpload();
    setUploadMessage({ message: result.message, success: true });

    if (result.jobId) {
      trackUploadJob(result.jobId);
    }
  }

  const chosen = () => {
    const item = selection();
    return item instanceof File ? [item] : item?.files ?? [];
  };
  const single = () => {
    const files = chosen();
    return files.length === 1 ? files[0] : undefined;
  };

  return (
    <section class="max-w-2xl mx-auto text-sm"
      onDragOver={event => event.preventDefault()}
      onDrop={event => {
        event.preventDefault();
        if (uploadBusy() || complete() || !event.dataTransfer) return;
        (selectParts ?? select)(event.dataTransfer.files);
      }}>
      <button type="button" class="flex items-center gap-1 py-2 mb-3 text-primary hover:underline disabled:opacity-50"
        disabled={uploadBusy()} onClick={props.back}><IconChevronLeft /> Sources</button>
      <div class="flex items-center gap-3 mb-5">
        <SourceIcon source={props.icon} class="size-7 shrink-0" style={{ color: getSourceColorValue(props.icon) }} />
        <div class="min-w-0">
          <h2 class="text-lg font-medium">{complete() ? "Import complete" : title()}</h2>
          <p class="text-muted-foreground break-all">{props.source.name}{props.source.account && ` · ${props.source.account}`}</p>
        </div>
      </div>
      <Show when={!complete()}>
        <label class={manifest() || selection()
          ? "relative flex items-center gap-2 border-b border-border py-3 cursor-pointer focus-within:ring-2 focus-within:ring-ring"
          : "relative block text-center rounded-xl cursor-pointer border border-dashed border-primary/50 bg-primary/5 p-6 hover:bg-primary/10 focus-within:ring-2 focus-within:ring-ring"}>
          <input id="file-upload" type="file" class="sr-only" multiple={batch()}
            aria-label={batch() ? "Claude export JSON or ZIP" : "File to upload"}
            accept={batch() ? ".json,.zip" : claude() ? ".zip" : undefined}
            disabled={uploadBusy()} onChange={event => {
              const input = event.currentTarget;
              if (input.files) select(input.files);
              input.value = "";
            }} />
          <Show when={manifest() || selection()} fallback={
            <>
              <IconCloudUpload class="mx-auto size-8 text-primary mb-2" />
              <span class="block text-base font-medium">{claude() ? "Drop your export here" : "Drop a file here"}</span>
              <span class="block text-muted-foreground my-3">
                {batch() ? "Use the JSON from Claude’s email or the ZIPs you already have." :
                  claude() ? "Choose a Claude ZIP." : props.source.patterns?.join(", ")}
              </span>
              <span class="inline-block rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground">
                {batch() ? "Choose files" : "Choose file"}
              </span>
            </>
          }>
            <IconAttachFile class="shrink-0 size-5 text-primary" />
            <span class="wrap-anywhere">{(manifest() ?? single())?.name ?? `${chosen().length} ZIPs selected`}</span>
            <Show when={single()}>
              {file => <span class="shrink-0 text-muted-foreground">{formatFileSize(file().size)}</span>}
            </Show>
            <span class="ml-auto shrink-0 text-primary">Change</span>
          </Show>
        </label>
        <Show when={selection()}>
          <Show when={chosen().length > 1}>
            <For each={chosen()}>{file => (
              <div class="flex justify-between gap-3 border-b border-border py-3 text-muted-foreground">
                <span class="break-all">{file.name}</span><span class="shrink-0">{formatFileSize(file.size)}</span>
              </div>
            )}</For>
            <p class="mt-3 text-muted-foreground">Check that all parts are from the same export.</p>
          </Show>
          <button type="button" class="mt-4 rounded-lg bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50"
            disabled={uploadBusy()} onClick={() => handleUpload(selection())}>
            {chosen().length > 1 ? `Import ${chosen().length} ZIPs` : claude() ? "Import ZIP" : "Upload"}
          </button>
        </Show>
        <Show when={manifest()} keyed>
          {file => (
            <Show when={batch()} fallback={<p role="alert" class="mt-3 text-destructive">Choose a local Claude inbox with an account to use an export JSON.</p>}>
              <ClaudeManifest file={file} busy={uploadBusy()} upload={handleUpload} clearMessage={() => setUploadMessage(null)}
                bindDrop={handler => { selectParts = handler; }}
                destination={automatic() ? props.source : undefined} collecting={setCollecting} finish={finishUpload} />
            </Show>
          )}
        </Show>
        <Show when={!selection() && !manifest()}>
          <Show when={automatic()}><ClaudeDownloadCheck /></Show>
          <Show when={props.lastImport}>{date => (
            <p class="mt-5 flex justify-between text-muted-foreground">Last import <span>{formatRelativeTime(date())}</span></p>
          )}</Show>
        </Show>
      </Show>
      <Show when={uploadMessage()}>{msg => (
        <div role={msg().success ? "status" : "alert"} class={`mt-4 flex items-center gap-2 break-words rounded-lg bg-card p-4 ${msg().success ? "" : "text-destructive"}`}>
          <Show when={complete()}><IconCheck class="size-5 shrink-0 text-primary" /></Show>
          <span class="min-w-0">{msg().message}</span>
        </div>
      )}</Show>
      <Show when={complete()}>
        <div class="mt-4 flex items-center gap-4">
          <button type="button" class="rounded-lg bg-primary text-primary-foreground px-4 py-2" onClick={props.back}>Done</button>
          <button type="button" class="text-primary hover:underline" onClick={props.activity}>View activity</button>
          <button type="button" class="text-primary hover:underline" onClick={resetUpload}>Import another</button>
        </div>
      </Show>
    </section>
  );
}
