import { useSearchParams } from "@solidjs/router";
import { sourceLabel } from "@shared/sources";
import { createQuery } from "@tanstack/solid-query";
import { createEffect, createSignal, For, on, onMount, Show } from "solid-js";
import { JUDGE_DEPTH, type JudgementSummary, type ShownResult } from "@shared/judging";
import { fetchEvent, fetchSearch, fetchSemanticSearch } from "../lib/api";
import { useJudgementSummary, useSaveJudgement } from "../lib/queries";
import { parseQuery } from "../lib/query-parser";
import { normalizeRouteParam } from "../lib/route-params";
import { buildEventUrl, ROUTES } from "../lib/routes";
import { getSourceColorStyle } from "../lib/source-styles";
import type { TimelineEvent } from "../lib/types";
import LoadError from "../ui/LoadError";

type Grade = 1 | 2;

interface PoolRow extends ShownResult {
  event: TimelineEvent;
}

/** FNV-1a: a stable number for a string, so a question always shuffles its pool the same way. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Both engines' top results, each event once, in an order seeded from the question. */
async function fetchPool(question: string, signal: AbortSignal): Promise<PoolRow[]> {
  const [semantic, keyword] = await Promise.all([
    fetchSemanticSearch({ q: question, limit: JUDGE_DEPTH, signal }),
    fetchSearch(parseQuery(question), undefined, { limit: JUDGE_DEPTH, signal }),
  ]);
  const pool = new Map<number, PoolRow>();
  const add = (events: TimelineEvent[], engine: "semantic_rank" | "keyword_rank") => {
    events.slice(0, JUDGE_DEPTH).forEach((event, index) => {
      const row = pool.get(event.id) ?? { event, event_id: event.id, semantic_rank: null, keyword_rank: null };
      row[engine] ??= index + 1;
      pool.set(event.id, row);
    });
  };
  add(semantic.events, "semantic_rank");
  add(keyword.events, "keyword_rank");
  return [...pool.values()].sort((a, b) => hash(`${question}\n${a.event_id}`) - hash(`${question}\n${b.event_id}`));
}

/** `#1234`, `1234`, or a link containing `/event/1234`. */
function parseEventRef(text: string): number | undefined {
  const match = text.trim().match(/\/event\/(\d+)|^#?(\d+)$/);
  const id = match ? Number(match[1] ?? match[2]) : Number.NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function describeRanks(row: ShownResult): string {
  const parts = [
    row.semantic_rank !== null && `semantic #${row.semantic_rank}`,
    row.keyword_rank !== null && `keyword #${row.keyword_rank}`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "pasted, in neither top 10";
}

function formatTimestamp(ts: string | Date | null): string {
  if (!ts) return "—";
  return (ts instanceof Date ? ts : new Date(ts)).toLocaleString();
}

function countOf(count: number, total: number): string {
  return total > 0 ? `${count} of ${total} (${Math.round((count / total) * 100)}%)` : `${count} of ${total}`;
}

function Score(props: { summary: JudgementSummary }) {
  const semantic = () => props.summary.found_by_both + props.summary.semantic_only;
  const keyword = () => props.summary.found_by_both + props.summary.keyword_only;
  const searches = (n: number, prefix = "") => `${n} ${prefix}search${n === 1 ? "" : "es"}`;
  return (
    <div class="rounded-lg bg-card p-4 space-y-1 text-sm" data-testid="judge-score">
      <p class="font-medium">
        Across {searches(props.summary.questions, "judged ")}, semantic found{" "}
        {countOf(semantic(), props.summary.answers)} answers in its top {JUDGE_DEPTH}, keyword found{" "}
        {countOf(keyword(), props.summary.answers)}.
      </p>
      <p class="text-muted-foreground">
        Found by both {props.summary.found_by_both} · semantic only {props.summary.semantic_only} · keyword only{" "}
        {props.summary.keyword_only} · neither (pasted) {props.summary.found_by_neither}
      </p>
      <p class="text-muted-foreground">
        Per question: semantic better on {props.summary.semantic_better}, keyword better on{" "}
        {props.summary.keyword_better}, same on {props.summary.same}.
        <Show when={props.summary.no_answer_questions > 0}>
          {" "}
          {searches(props.summary.no_answer_questions)} with no answer are not counted.
        </Show>
      </p>
      <p class="text-xs text-muted-foreground">
        Answers are results marked Right or Related. Keyword results are newest first, not ranked by relevance. With
        fewer than about 30 judged searches, a gap of two or three questions is noise.
      </p>
    </div>
  );
}

export default function JudgeView() {
  const [searchParams, setSearchParams] = useSearchParams();
  const question = () => normalizeRouteParam(searchParams.q).trim();
  const [draft, setDraft] = createSignal(normalizeRouteParam(searchParams.q));
  const [marks, setMarks] = createSignal<Record<number, Grade>>({});
  const [pasted, setPasted] = createSignal<TimelineEvent[]>([]);
  const [pasteText, setPasteText] = createSignal("");
  const [pasteError, setPasteError] = createSignal<string | null>(null);
  const [noAnswer, setNoAnswer] = createSignal(false);
  const [saved, setSaved] = createSignal<{ case_id: number; name: string } | null>(null);
  const [pasting, setPasting] = createSignal(false);

  let inputRef: HTMLInputElement | undefined;
  onMount(() => inputRef?.focus());

  // The pool must not change while it is being judged, so it never goes stale.
  const pool = createQuery(() => ({
    queryKey: ["judgePool", question()],
    queryFn: ({ signal }) => fetchPool(question(), signal),
    enabled: question().length > 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  }));
  const save = useSaveJudgement();
  const summary = useJudgementSummary(() => saved() !== null);

  const rows = (): PoolRow[] => [
    ...(pool.data ?? []),
    ...pasted().map((event) => ({ event, event_id: event.id, semantic_rank: null, keyword_rank: null })),
  ];
  const answers = () =>
    Object.entries(marks()).map(([id, grade]) => ({ event_id: Number(id), grade }));
  const canSave = () =>
    !saved() && !save.isPending && !pasting() && pool.isSuccess && (noAnswer() || answers().length > 0);

  // Marks belong to one question: start afresh whenever the URL's question
  // changes, including on Back and Forward.
  createEffect(
    on(
      question,
      () => {
        setDraft(normalizeRouteParam(searchParams.q));
        setMarks({});
        setPasted([]);
        setPasteText("");
        setPasteError(null);
        setNoAnswer(false);
        setSaved(null);
        save.reset();
      },
      { defer: true },
    ),
  );

  const submit = (e: Event) => {
    e.preventDefault();
    setSearchParams({ q: draft().trim() || undefined });
  };

  const toggle = (id: number, grade: Grade) => {
    const { [id]: current, ...rest } = marks();
    setMarks(current === grade ? rest : { ...rest, [id]: grade });
  };

  const addPasted = async (e: Event) => {
    e.preventDefault();
    setPasteError(null);
    const id = parseEventRef(pasteText());
    if (id === undefined) {
      setPasteError("Paste a link to an event, or its #id.");
      return;
    }
    if (!rows().some((row) => row.event_id === id)) {
      const asked = question();
      setPasting(true);
      let event: TimelineEvent | null;
      try {
        event = await fetchEvent(id);
      } catch (error) {
        setPasteError(String(error));
        return;
      } finally {
        setPasting(false);
      }
      if (question() !== asked) return;
      if (!event) {
        setPasteError(`No event #${id}.`);
        return;
      }
      if (!rows().some((row) => row.event_id === id)) setPasted([...pasted(), event]);
    }
    setMarks({ ...marks(), [id]: 2 });
    setPasteText("");
  };

  const saveJudgement = () => {
    const data = pool.data;
    if (!data) return;
    const asked = question();
    save.mutate(
      {
        question: asked,
        shown: data.map(({ event_id, semantic_rank, keyword_rank }) => ({ event_id, semantic_rank, keyword_rank })),
        answers: noAnswer() ? [] : answers(),
        no_answer: noAnswer(),
      },
      { onSuccess: (result) => question() === asked && setSaved(result.judgement) },
    );
  };

  const gradeButton = (row: PoolRow, grade: Grade, label: string) => (
    <button
      type="button"
      aria-pressed={marks()[row.event_id] === grade}
      disabled={noAnswer() || saved() !== null || save.isPending}
      class={`rounded-md border px-2 py-1 text-xs disabled:opacity-50 ${
        marks()[row.event_id] === grade
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border text-muted-foreground enabled:hover:bg-accent enabled:hover:text-foreground"
      }`}
      onClick={() => toggle(row.event_id, grade)}
    >
      {label}
    </button>
  );

  return (
    <div class="h-full overflow-auto">
      <div class="max-w-3xl mx-auto px-4 py-6 space-y-4">
        <div class="space-y-1">
          <h1 class="text-lg font-medium">Judge a search</h1>
          <p class="text-sm text-muted-foreground">
            Search the way you normally would, then mark the results that answer it. Semantic and keyword results are
            mixed together; which search found what is shown after you save.
          </p>
        </div>

        <form class="flex gap-2" onSubmit={submit}>
          <input
            ref={inputRef}
            type="search"
            aria-label="Question"
            placeholder="What are you looking for?"
            value={draft()}
            onInput={(e) => setDraft(e.currentTarget.value)}
            class="flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
          <button
            type="submit"
            class="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            Search
          </button>
        </form>

        <Show when={saved()}>
          {(result) => (
            <div class="space-y-3">
              <Show when={summary.isLoadingError}>
                <LoadError what="the score" class="text-sm" onRetry={() => summary.refetch()} />
              </Show>
              <Show when={summary.data?.summary}>{(data) => <Score summary={data()} />}</Show>
              <p class="text-sm text-muted-foreground">
                Saved as{" "}
                <a class="text-primary hover:underline" href={`${ROUTES.EVAL}?case=${result().case_id}`}>
                  {result().name}
                </a>
                .
              </p>
            </div>
          )}
        </Show>

        <Show when={pool.error}>
          <p class="text-sm text-red-400">{String(pool.error)}</p>
        </Show>
        <Show when={pool.isFetching}>
          <p class="text-sm text-muted-foreground">Searching…</p>
        </Show>

        <Show when={pool.isSuccess}>
          <div class="space-y-1" data-testid="judge-pool">
            <For each={rows()} fallback={<p class="text-sm text-muted-foreground">Neither search found anything.</p>}>
              {(row) => (
                <div class="flex items-start gap-2 rounded-md bg-card px-3 py-2" data-testid="judge-row">
                  <span
                    class="mt-0.5 inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-xs font-medium source-badge"
                    style={getSourceColorStyle(row.event.source)}
                  >
                    {sourceLabel(row.event.source)}
                  </span>
                  <div class="min-w-0 flex-1">
                    <a
                      class="block truncate text-sm hover:underline"
                      href={buildEventUrl(row.event_id)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {row.event.title ?? row.event.content ?? `#${row.event_id}`}
                    </a>
                    <p class="truncate text-xs text-muted-foreground">
                      {formatTimestamp(row.event.timestamp)}
                      <Show when={row.event.content && row.event.content !== row.event.title}>
                        {" · "}
                        {row.event.content}
                      </Show>
                    </p>
                    <Show when={saved()}>
                      <p class="text-xs font-medium text-foreground" data-testid="judge-reveal">
                        {describeRanks(row)}
                      </p>
                    </Show>
                  </div>
                  <div class="flex shrink-0 items-center gap-1">
                    {gradeButton(row, 2, "Right")}
                    {gradeButton(row, 1, "Related")}
                  </div>
                </div>
              )}
            </For>
          </div>

          <Show when={!saved()}>
            <div class="rounded-lg bg-card p-3 space-y-2">
              <form class="flex gap-2" onSubmit={addPasted}>
                <input
                  type="text"
                  aria-label="Missing answer"
                  placeholder="The answer isn't here? Paste its link or #id"
                  value={pasteText()}
                  disabled={noAnswer()}
                  onInput={(e) => setPasteText(e.currentTarget.value)}
                  class="flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={noAnswer() || pasting()}
                  class="rounded-md bg-secondary px-3 py-1.5 text-sm text-secondary-foreground enabled:hover:opacity-90 disabled:opacity-50"
                >
                  Add
                </button>
              </form>
              <Show when={pasteError()}>
                <p class="text-xs text-red-400">{pasteError()}</p>
              </Show>
              <label class="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={noAnswer()}
                  disabled={answers().length > 0 || save.isPending}
                  onChange={(e) => setNoAnswer(e.currentTarget.checked)}
                />
                There is no answer
              </label>
            </div>

            <div class="flex items-center gap-3">
              <button
                type="button"
                disabled={!canSave()}
                onClick={saveJudgement}
                class="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground enabled:hover:opacity-90 disabled:opacity-50"
              >
                Save
              </button>
              <Show when={save.error}>
                <p class="text-sm text-red-400">{String(save.error)}</p>
              </Show>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  );
}
