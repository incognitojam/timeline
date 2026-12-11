/**
 * Where two transcripts of one recording differ, so the owner can judge them
 * by listening to just those stretches rather than reading both whole.
 *
 * The call is cut into WINDOW_SECONDS windows by word time. A window differs
 * when a word one transcript has in it is not among the other's words there
 * (by longest common subsequence, ignoring case and punctuation). The other's
 * words are taken from MARGIN_SECONDS either side too, since two runs can time
 * the same word a little differently and put it either side of a window's
 * edge. Adjacent differing windows join into stretches of at most MAX_WINDOWS
 * windows, and the MAX_STRETCHES that differ most are returned in time order.
 */
import type { LabelledWord } from "./render";

const WINDOW_SECONDS = 30;
const MARGIN_SECONDS = 3;
const MAX_WINDOWS = 3;
const MAX_STRETCHES = 12;
/**
 * The largest alignment table built. Words without times all fall in one
 * window, which could otherwise need hundreds of megabytes; past this, words
 * are matched by how often each occurs instead of in order.
 */
const MAX_CELLS = 4_000_000;

export interface ComparedTurn {
  speaker: string;
  /** The turn's text in order, split where it changes between in both and in this one only. */
  parts: { text: string; changed: boolean }[];
}

export interface Stretch {
  /** Seconds from the start of the recording. */
  start: number;
  end: number;
  /** Words in one transcript and not the other, in this stretch. */
  changed: number;
  current: ComparedTurn[];
  other: ComparedTurn[];
}

/** Each word's time, carrying the last known time over words Scribe gave none. */
function timed(words: readonly LabelledWord[]): { word: LabelledWord; at: number }[] {
  let at = 0;
  return words.map((word) => {
    if (word.start !== null) at = word.start;
    return { word, at };
  });
}

function token(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
}

/** For each of `a` and `b`, the tokens beyond as many as the other has of the same. */
function unmatchedByCount(a: readonly string[], b: readonly string[]): [boolean[], boolean[]] {
  const mark = (tokens: readonly string[], other: readonly string[]) => {
    const left = new Map<string, number>();
    for (const token of other) left.set(token, (left.get(token) ?? 0) + 1);
    return tokens.map((token) => {
      const count = left.get(token) ?? 0;
      left.set(token, count - 1);
      return count <= 0;
    });
  };
  return [mark(a, b), mark(b, a)];
}

/** For each of `a` and `b`, whether each token is outside their longest common subsequence. */
function unmatched(a: readonly string[], b: readonly string[]): [boolean[], boolean[]] {
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) return unmatchedByCount(a, b);
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j]
        ? (table[(i + 1) * width + j + 1] as number) + 1
        : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
    }
  }
  const outA = a.map(() => true);
  const outB = b.map(() => true);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      outA[i++] = false;
      outB[j++] = false;
    } else if ((table[(i + 1) * width + j] as number) >= (table[i * width + j + 1] as number)) i++;
    else j++;
  }
  return [outA, outB];
}

/** Words that count: those with letters or digits once punctuation is gone. */
function tokens(words: readonly { word: LabelledWord }[]): { index: number; token: string }[] {
  const found: { index: number; token: string }[] = [];
  words.forEach(({ word }, index) => {
    const value = word.isWord ? token(word.text) : "";
    if (value !== "") found.push({ index, token: value });
  });
  return found;
}

/** Indexes into `words` of those not found, in order, among `others`. */
function unmatchedIn(words: readonly { word: LabelledWord }[], others: readonly { word: LabelledWord }[]): Set<number> {
  const mine = tokens(words);
  const [out] = unmatched(mine.map((t) => t.token), tokens(others).map((t) => t.token));
  return new Set(mine.filter((_, i) => out[i]).map((t) => t.index));
}

/** The words as turns, with the words outside the other side's marked. */
function comparedTurns(words: readonly { word: LabelledWord }[], changed: ReadonlySet<number>): ComparedTurn[] {
  const flags = words.map((_, index) => changed.has(index));
  // Spacing and punctuation go with the word before; spacing is marked only inside a changed run.
  for (let index = 0; index < words.length; index++) {
    if (words[index]?.word.isWord) continue;
    const before = flags[index - 1] ?? false;
    const nextWord = words.slice(index + 1).findIndex(({ word }) => word.isWord);
    const after = nextWord === -1 ? false : (flags[index + 1 + nextWord] ?? false);
    flags[index] = before && (after || (words[index]?.word.text.trim() ?? "") !== "");
  }
  const turns: (ComparedTurn & { speakerId: string | null })[] = [];
  words.forEach(({ word }, index) => {
    let turn = turns.at(-1);
    if (!turn || (word.isWord && turn.speakerId !== word.speakerId)) {
      if (!word.isWord) return;
      turn = { speakerId: word.speakerId, speaker: word.speaker, parts: [] };
      turns.push(turn);
    }
    const flag = flags[index] ?? false;
    const last = turn.parts.at(-1);
    if (last && last.changed === flag) last.text += word.text;
    else turn.parts.push({ text: word.text, changed: flag });
  });
  return turns.map(({ speaker, parts }) => {
    const first = parts[0];
    const end = parts.at(-1);
    if (first) first.text = first.text.trimStart();
    if (end) end.text = end.text.trimEnd();
    return { speaker, parts: parts.filter((part) => part.text !== "") };
  });
}

/** The stretches where `other` differs most from `current`, in time order. */
export function compareTranscripts(current: readonly LabelledWord[], other: readonly LabelledWord[]): Stretch[] {
  const a = timed(current);
  const b = timed(other);
  const last = Math.max(a.at(-1)?.at ?? 0, b.at(-1)?.at ?? 0);
  const count = Math.floor(last / WINDOW_SECONDS) + 1;
  const between = (words: typeof a, from: number, to: number) => words.filter(({ at }) => at >= from && at < to);
  /** The words of windows `from` to `to` on each side not found on the other, with the margin. */
  const changedIn = (from: number, to: number) => {
    const start = from * WINDOW_SECONDS;
    const end = to * WINDOW_SECONDS;
    const left = between(a, start, end);
    const right = between(b, start, end);
    return {
      left,
      right,
      changedLeft: unmatchedIn(left, between(b, start - MARGIN_SECONDS, end + MARGIN_SECONDS)),
      changedRight: unmatchedIn(right, between(a, start - MARGIN_SECONDS, end + MARGIN_SECONDS)),
    };
  };

  const differs: number[] = [];
  for (let window = 0; window < count; window++) {
    const { changedLeft, changedRight } = changedIn(window, window + 1);
    if (changedLeft.size + changedRight.size > 0) differs.push(window);
  }

  const spans: [from: number, to: number][] = [];
  for (const window of differs) {
    const span = spans.at(-1);
    if (span && span[1] === window && span[1] - span[0] < MAX_WINDOWS) span[1] = window + 1;
    else spans.push([window, window + 1]);
  }

  const stretches = spans.map(([from, to]): Stretch => {
    const { left, right, changedLeft, changedRight } = changedIn(from, to);
    // To the end of the last word said in it, which can run past the window.
    const spoken = [...left, ...right].reduce((latest, { word, at }) => Math.max(latest, word.end ?? at, at), 0);
    return {
      start: from * WINDOW_SECONDS,
      end: Math.max(from * WINDOW_SECONDS + 1, Math.ceil(spoken)),
      changed: changedLeft.size + changedRight.size,
      current: comparedTurns(left, changedLeft),
      other: comparedTurns(right, changedRight),
    };
  });
  return stretches
    .sort((x, y) => y.changed - x.changed || x.start - y.start)
    .slice(0, MAX_STRETCHES)
    .sort((x, y) => x.start - y.start);
}
