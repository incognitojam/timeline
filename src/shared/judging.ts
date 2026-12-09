/**
 * Judged searches (the Judge page, src/db/eval.ts): the shapes the page sends
 * and the running score it reads back.
 */

/** How deep each engine is judged: the depth recall@10 scores. */
export const JUDGE_DEPTH = 10;

/** One result in a judged pool: where each engine ranked it, null when it did not return it. */
export interface ShownResult {
  event_id: number;
  semantic_rank: number | null;
  keyword_rank: number | null;
}

/** What the Judge page sends to save one judged search. */
export interface JudgementInput {
  question: string;
  shown: ShownResult[];
  /** Results ticked Right (2) or Related (1), and pasted answers, which are not in `shown`. */
  answers: Array<{ event_id: number; grade: 1 | 2 }>;
  /** "There is no answer": saved as a `none` expectation instead of answers. */
  no_answer: boolean;
}

/**
 * The running score over every judged search, from the ranks stored when it
 * was judged: no search is re-run. An answer is an event marked Right or
 * Related, as recall@10 in src/eval/scoring.ts counts it.
 */
export interface JudgementSummary {
  questions: number;
  /** Judged as having no answer; they have no answers to find, so they are not in the counts below. */
  no_answer_questions: number;
  answers: number;
  found_by_both: number;
  semantic_only: number;
  keyword_only: number;
  /** In neither top 10: pasted on the Judge page, or added later on /eval. */
  found_by_neither: number;
  /** Per question with answers: which engine found more of them. */
  semantic_better: number;
  keyword_better: number;
  same: number;
}

