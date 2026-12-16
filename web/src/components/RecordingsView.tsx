import { recordingAppLabel } from "@platforms/call-recordings/shared/recording";
import type { RecordingSummary } from "@shared/recordings";
import { createInfiniteQuery } from "@tanstack/solid-query";
import { createMemo, createSignal, ErrorBoundary, For, Show, Suspense } from "solid-js";
import { fetchRecordings } from "../lib/api";
import { formatDateSeparator, formatTime } from "../lib/format";
import { queryKeys } from "../lib/queries";
import { getSourceColorValue } from "../lib/source-styles";
import RecordingContacts from "../platforms/call-recordings/RecordingContacts";
import RecordingPlayer, { clock } from "../platforms/call-recordings/RecordingPlayer";
import RecordingTranscript from "../platforms/call-recordings/RecordingTranscript";
import { IconChevronDown } from "../ui/icons";
import SourceIcon from "./SourceIcon";

function Details(props: { row: RecordingSummary }) {
  let seek: ((seconds: number) => void) | undefined;
  return (
    <div class="min-w-0 px-3 pb-4 sm:pl-14">
      <RecordingContacts event={props.row} contacts={props.row.contacts} />
      <RecordingPlayer recording={props.row} playable={props.row.playable} onSeekReady={fn => { seek = fn; }} />
      <ErrorBoundary fallback={<p role="alert">Could not load transcript.</p>}>
        <Suspense fallback={<p class="text-sm text-muted-foreground">Loading transcript…</p>}>
          <RecordingTranscript eventId={props.row.id} durationMs={props.row.duration_ms} playable={props.row.playable}
            pixel={props.row.source === "pixel-recorder"} seek={props.row.playable ? seconds => seek?.(seconds) : undefined} />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}

function Library() {
  const [expanded, setExpanded] = createSignal<number>();
  const query = createInfiniteQuery(() => ({
    queryKey: queryKeys.recordings(),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fetchRecordings(pageParam, signal),
    getNextPageParam: page => page.nextCursor,
    refetchInterval: query => query.state.data?.pages.some(page => page.recordings.some(row => row.transcribing)) ? 10_000 : false,
  }));
  const rows = createMemo(() => query.data?.pages.flatMap(page => page.recordings) ?? []);
  return (
    <>
      <Show when={query.isPending}><p role="status">Loading recordings…</p></Show>
      <Show when={query.isSuccess && !rows().length}><p class="text-sm text-muted-foreground">No recordings yet.</p></Show>
      <For each={rows().map(row => row.id)}>{(id, index) => {
        const row = () => rows()[index()];
        const day = () => formatDateSeparator(row().timestamp);
        const open = () => expanded() === id;
        const pixel = row().source === "pixel-recorder";
        const title = () => row().contacts.map(person => person.name).join(", ") || row().title || (pixel ? "Untitled recording" : "Unknown caller");
        const subtitle = () => {
          const { app } = row();
          return pixel ? "Pixel Recorder" : app ? recordingAppLabel(app) + " call" : "Call";
        };
        const color = getSourceColorValue(row().source);
        return (
          <>
            <Show when={!index() || formatDateSeparator(rows()[index() - 1]?.timestamp ?? null) !== day()}>
              <h2 class="mt-6 mb-1 px-3 text-xs font-medium text-muted-foreground">{day()}</h2>
            </Show>
            <div class="border-b border-border" classList={{ "bg-primary/5": open() }}>
              <button type="button" class="flex w-full items-center gap-2 rounded-sm px-3 py-3 text-left hover:bg-accent sm:gap-3"
                aria-expanded={open()} onClick={() => setExpanded(open() ? undefined : id)}>
                <span class="flex size-8 shrink-0 items-center justify-center rounded-full" style={{ color, background: "color-mix(in srgb, currentColor 12%, transparent)" }}>
                  <SourceIcon source={row().source} class="size-5" />
                </span>
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-sm font-medium">{title()}</span>
                  <span class="block truncate text-xs text-muted-foreground">
                    {subtitle()} · {formatTime(row().timestamp)}
                  </span>
                </span>
                <span class="flex shrink-0 flex-col-reverse items-end gap-0.5 text-xs sm:flex-row sm:items-center sm:gap-5">
                  <span class={row().transcribed ? "text-primary" : "text-muted-foreground"}>{row().transcribed ? "Transcribed" : "No transcript"}</span>
                  <span class="tabular-nums sm:w-14 sm:text-right">{row().duration_ms ? clock(row().duration_ms ?? 0) : "—"}</span>
                </span>
                <IconChevronDown aria-hidden class="size-4 shrink-0 text-muted-foreground" classList={{ "rotate-180": open() }} />
              </button>
              <Show when={open()}><Details row={row()} /></Show>
            </div>
          </>
        );
      }}</For>
      <Show when={query.isError}>
        <p role="alert" class="mt-3 text-sm">Could not load recordings. <button type="button" class="text-primary" onClick={() => query.isFetchNextPageError ? query.fetchNextPage() : query.refetch()}>Retry</button></p>
      </Show>
      <Show when={query.hasNextPage && !query.isError}>
        <button type="button" class="mt-4 w-full rounded-sm border border-border py-2 text-sm hover:bg-accent" disabled={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
          {query.isFetchingNextPage ? "Loading…" : "Load more"}
        </button>
      </Show>
    </>
  );
}

export default function RecordingsView() {
  return (
    <div class="mx-auto w-full max-w-3xl px-3 pt-6 pb-12 sm:px-5">
      <h1 class="mb-5 font-display text-2xl font-medium">Recordings</h1>
      <Library />
    </div>
  );
}
