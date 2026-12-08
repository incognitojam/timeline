import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createStore } from "solid-js/store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchSearch, fetchSemanticSearch, saveJudgementApi } from "../lib/api";
import type { TimelineEvent } from "../lib/types";
import JudgeView from "./JudgeView";

const router = vi.hoisted(() => ({ params: { q: "" } as { q?: string } }));

vi.mock("@solidjs/router", () => ({
  useSearchParams: () => [router.params, vi.fn()],
}));

vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  fetchSemanticSearch: vi.fn(),
  fetchSearch: vi.fn(),
  fetchJudgementSummary: vi.fn(async () => ({
    summary: {
      questions: 1,
      no_answer_questions: 0,
      answers: 1,
      found_by_both: 0,
      semantic_only: 1,
      keyword_only: 0,
      found_by_neither: 0,
      semantic_better: 1,
      keyword_better: 0,
      same: 0,
    },
  })),
  saveJudgementApi: vi.fn(async () => ({ judgement: { case_id: 7, query_id: 9, name: "judged-2026-03-01T10:00:00.000Z" } })),
}));

function makeEvent(id: number): TimelineEvent {
  return {
    id,
    source: "manual",
    source_id: String(id),
    source_account: null,
    type: "note",
    timestamp: "2026-03-01T10:00:00.000Z",
    end_timestamp: null,
    duration_ms: null,
    title: `Note ${id}`,
    content: null,
    latitude: null,
    longitude: null,
    location_name: null,
    people: null,
    tags: null,
    raw_data: "{}",
    imported_at: "2026-03-01T10:00:00.000Z",
    import_batch: null,
    conversation_id: null,
  };
}

function renderJudge() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(() => (
    <QueryClientProvider client={queryClient}>
      <JudgeView />
    </QueryClientProvider>
  ));
}

async function rowTitles(): Promise<string[]> {
  const rows = await screen.findAllByTestId("judge-row");
  return rows.map((row) => row.querySelector("a")?.textContent ?? "");
}

let setParams: (q: string) => void;

beforeEach(() => {
  const [params, set] = createStore<{ q?: string }>({ q: "train tickets to the coast" });
  router.params = params;
  setParams = (q) => set("q", q);
  vi.mocked(fetchSemanticSearch).mockResolvedValue({
    events: [1, 2, 3, 4, 5].map((id) => ({ ...makeEvent(id), distance: 0.1 * id })),
    count: 5,
  });
  vi.mocked(fetchSearch).mockResolvedValue({ events: [4, 6, 7].map(makeEvent), count: 3, nextCursor: null });
  vi.mocked(saveJudgementApi).mockClear();
});

describe("JudgeView", () => {
  it("merges both engines into one list, each event once, in the same order after a reload", async () => {
    renderJudge();
    const first = await rowTitles();
    expect(first).toHaveLength(7);
    expect(new Set(first).size).toBe(7);
    cleanup();

    renderJudge();
    expect(await rowTitles()).toEqual(first);
  });

  it("hides which engine found a result until the judgement is saved", async () => {
    renderJudge();
    await rowTitles();
    const pool = screen.getByTestId("judge-pool");
    expect(pool.textContent).not.toMatch(/semantic|keyword|0\.\d{3}/i);
    expect(screen.queryAllByTestId("judge-reveal")).toHaveLength(0);

    const row = screen.getAllByTestId("judge-row").find((el) => el.textContent?.includes("Note 4"));
    if (!row) throw new Error("Note 4 is not in the pool");
    fireEvent.click(row.querySelector("button") as HTMLButtonElement);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByTestId("judge-score")).toHaveTextContent("semantic found 1 of 1 (100%)");
    expect(vi.mocked(saveJudgementApi).mock.calls[0][0]).toMatchObject({
      question: "train tickets to the coast",
      answers: [{ event_id: 4, grade: 2 }],
      no_answer: false,
    });
    expect(vi.mocked(saveJudgementApi).mock.calls[0][0].shown).toContainEqual({
      event_id: 4,
      semantic_rank: 4,
      keyword_rank: 1,
    });
    expect(row).toHaveTextContent("semantic #4 · keyword #1");
    expect(screen.getAllByTestId("judge-reveal")).toHaveLength(7);
  });

  it("starts afresh when the question in the URL changes, as on Back", async () => {
    renderJudge();
    await rowTitles();
    fireEvent.click(screen.getAllByTestId("judge-row")[0].querySelector("button") as HTMLButtonElement);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

    setParams("ferry timetable");
    await rowTitles();
    expect(screen.getByLabelText("Question")).toHaveValue("ferry timetable");
    expect(screen.getByTestId("judge-pool").querySelectorAll("[aria-pressed=true]")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
