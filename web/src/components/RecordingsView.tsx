import { recordingAppLabel } from "@platforms/call-recordings/shared/recording";
import { parseRecordingId, type RecordingSummary, wallClock } from "@shared/recordings";
import { createInfiniteQuery, keepPreviousData } from "@tanstack/solid-query";
import { useSearchParams } from "@solidjs/router";
import { createMemo, createSignal, ErrorBoundary, For, Match, onCleanup, Show, Suspense, Switch } from "solid-js";
import { fetchRecordings } from "../lib/api";
import { formatDateSeparator, formatPlaybackTime, formatTime } from "../lib/format";
import { queryKeys } from "../lib/queries";
import { getSourceColorValue } from "../lib/source-styles";
import RecordingContacts from "../platforms/call-recordings/RecordingContacts";
import RecordingPlayer, { type RecordingPosition } from "../platforms/call-recordings/RecordingPlayer";
import RecordingTranscript from "../platforms/call-recordings/RecordingTranscript";
import { IconChevronDown, IconSearch } from "../ui/icons";
import VocabularyLists from "../platforms/call-recordings/VocabularyLists";
import SourceIcon from "./SourceIcon";

function Details(props: { row: RecordingSummary }) {
  let seek: ((seconds: number) => void) | undefined;
  const [position, setPosition] = createSignal<RecordingPosition>();
  const [timeZone, setTimeZone] = createSignal<string>();
  const clock = createMemo(() => {
    const zone = timeZone();
    if (zone === undefined) return;
    try {
      return { zone, format: wallClock(props.row.timestamp, zone, true) };
    } catch (error) {
      // The browser may not recognise a time zone supported by the importer.
      if (!(error instanceof RangeError)) throw error;
      return null;
    }
  });
  return (
    <div class="min-w-0 px-3 pb-4 sm:pl-14">
      <RecordingContacts event={props.row} contacts={props.row.contacts} />
      <div class="flex flex-wrap items-center gap-x-3">
        <RecordingPlayer recording={props.row} playable={props.row.playable} clock={clock()}
          waveform={props.row.source === "call-recordings"} onSeekReady={(fn, current) => { seek = fn; setPosition(current); }} />
      </div>
      <ErrorBoundary fallback={<p role="alert">Could not load transcript.</p>}>
        <Suspense fallback={<p class="text-sm text-muted-foreground">Loading transcript…</p>}>
          <RecordingTranscript eventId={props.row.id} durationMs={props.row.duration_ms} playable={props.row.playable}
            position={props.row.playable ? position() : undefined} clock={clock()?.format} onTimeZone={setTimeZone}
            pixel={props.row.source === "pixel-recorder"} seek={props.row.playable ? seconds => seek?.(seconds) : undefined} />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}

function Library(props: { id?: number }) {
  const [expanded, setExpanded] = createSignal(props.id);
  const [search, setSearch] = createSignal("");
  const [source, setSource] = createSignal("");
  const [status, setStatus] = createSignal("");
  let debounce: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(debounce));
  const filters = createMemo(() => {
    const values: Record<string, string> = {};
    if (props.id) values.id = String(props.id);
    if (source()) values.source = source();
    if (status()) values.status = status();
    if (search()) values.q = search();
    return values;
  });
  const field = "h-9 min-w-0 rounded-md border border-border bg-background px-2 text-sm focus-visible:outline-primary";
  const query = createInfiniteQuery(() => ({
    queryKey: [...queryKeys.recordings(), filters()] as const,
    initialPageParam: undefined as string | undefined,
    placeholderData: keepPreviousData,
    queryFn: ({ queryKey, pageParam, signal }) => fetchRecordings(queryKey[1], pageParam, signal),
    getNextPageParam: page => page.nextCursor,
    refetchInterval: query => query.state.data?.pages.some(page => page.recordings.some(row => row.transcribing)) ? 10_000 : false,
  }));
  const rows = createMemo(() => query.isPending ? [] : query.data?.pages.flatMap(page => page.recordings) ?? []);
  return (
    <>
      <Show when={!props.id}>
        <div class="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-[1fr_auto_auto]">
          <label class="relative col-span-2 sm:col-span-1">
            <IconSearch class="absolute left-2.5 top-2 size-5 text-muted-foreground" aria-hidden />
            <input class={`${field} w-full pl-9`} type="search" maxLength={200} aria-label="Search names and transcripts" placeholder="Search names and transcripts"
              onInput={event => {
                const value = event.currentTarget.value.trim();
                clearTimeout(debounce);
                debounce = setTimeout(() => setSearch(value), 250);
              }} />
          </label>
          <select class={field} aria-label="Recording source" onChange={event => setSource(event.currentTarget.value)}>
            <option value="">All sources</option>
            <option value="call-recordings">Calls</option>
            <option value="pixel-recorder">Pixel Recorder</option>
          </select>
          <select class={field} aria-label="Transcript status" onChange={event => setStatus(event.currentTarget.value)}>
            <option value="">All statuses</option>
            <option value="transcribed">Transcribed</option>
            <option value="missing">No transcript</option>
          </select>
        </div>
      </Show>
      <Show when={query.isPending}><p role="status">Loading recordings…</p></Show>
      <Show when={query.isSuccess && !query.isPlaceholderData && !rows().length}>
        <p class="text-sm text-muted-foreground">
          {props.id ? "Recording not found." : Object.keys(filters()).length ? "No recordings match these filters." : "No recordings yet."}
        </p>
      </Show>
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
                  <span class="tabular-nums sm:w-14 sm:text-right">{row().duration_ms ? formatPlaybackTime(row().duration_ms ?? 0) : "—"}</span>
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
      <Show when={query.hasNextPage && !query.isPlaceholderData && !query.isError}>
        <button type="button" class="mt-4 w-full rounded-sm border border-border py-2 text-sm hover:bg-accent" disabled={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
          {query.isFetchingNextPage ? "Loading…" : "Load more"}
        </button>
      </Show>
    </>
  );
}

export default function RecordingsView() {
  const [params, navigate] = useSearchParams();
  const id = createMemo(() => parseRecordingId(params.id));
  const vocabulary = () => params.tab === "vocabulary";
  const linked = () => !vocabulary() && id() !== undefined;
  return (
    <div class="mx-auto w-full max-w-3xl px-3 pt-6 pb-12 sm:px-5">
      <h1 class="mb-5 font-display text-2xl font-medium">Recordings</h1>
      <nav aria-label="Recordings" class="mb-5 flex gap-5 border-b border-border text-sm">
        <For each={[linked() ? "All recordings" : "Library", "Vocabulary lists"]}>{(label, index) => (
          <button type="button" aria-current={!linked() && vocabulary() === (index() === 1) ? "page" : undefined}
            class="-mb-px border-b-2 border-transparent pb-2.5 text-muted-foreground hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-primary"
            onClick={() => navigate({ tab: index() === 1 ? "vocabulary" : undefined, id: undefined })}>{label}</button>
        )}</For>
      </nav>
      <Switch fallback={<Library />}>
        <Match when={vocabulary()}><VocabularyLists /></Match>
        <Match when={id() === null}><p role="alert">Invalid recording link.</p></Match>
        <Match when={id()} keyed>{id => <Library id={id} />}</Match>
      </Switch>
    </div>
  );
}
