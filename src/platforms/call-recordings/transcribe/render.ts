/**
 * Turns a Scribe response into speaker turns, and the turns into the text
 * stored in `events.content`: one line per turn, with the wall-clock time and
 * the speaker, which keeps it short for LLM tools. The card shows the turns.
 *
 * Detected speakers are numbered in the order they first speak. A correction
 * can assign a turn to another detected speaker or a new local speaker.
 *
 * Even with a two-speaker limit, Scribe sometimes splits a few words of a
 * call off into a speaker of their own. Only for those capped runs, a
 * speaker beyond the two who say most is folded when they say at most
 * STRAY_MAX_WORDS words and at most STRAY_MAX_SHARE of the call's: their words
 * go to the speaker talking before them (an unknown one included), or after
 * them at the very start. A lopsided call keeps both its speakers, and
 * nothing is folded when the second speaker says as little as a stray. A third
 * person who says only a word or two on a long call is folded too, and a
 * folded speaker cannot be named; a speaker the owner named before is never
 * folded.
 */

import { createHash } from "node:crypto";
import { wallClock } from "../../../shared/recordings";

/** Names by speaker id, including locally added speakers. */
export type SpeakerNames = Record<string, string>;

/** The edits in turn_speakers share one fingerprint and one fixed set of original turns. */
export interface TurnSpeakers {
  /** Visible detected speaker IDs in original order, so clearing names cannot fold a stray and shift the turns. */
  detected: string[];
  boundaries: string;
  byTurn: Record<number, string>;
  /** In save order. UTF-16 offsets refer to the displayed turn just before that batch. */
  batches?: { find: string; replace: string; startsByTurn: Record<number, number[]> }[];
}

export interface Turn {
  /** Set only on reassigned turns, for restoring the original speaker. */
  originalSpeakerId?: string;
  speakerId: string | null;
  /** The speaker's name, or `label` while unnamed. */
  speaker: string;
  /** "Speaker N", whether or not the speaker is named. */
  label: string;
  /** Seconds from the start of the recording. */
  start: number;
  /** Wall-clock HH:MM in the recording's time zone. */
  time: string;
  text: string;
}

/** Bind turn indices to the original speech, independent of names and wall-clock formatting. */
export function turnBoundaries(turns: readonly Pick<Turn, "speakerId" | "start" | "text">[]): string {
  const sequence = turns.map(turn => [turn.speakerId, turn.start, turn.text]);
  return createHash("sha256").update(JSON.stringify(sequence)).digest("base64url");
}

interface ScribeWord {
  text: string;
  start: number | null;
  end: number | null;
  type: string;
  speaker_id: string | null;
}

/** The words of a stored Scribe response; throws when it is not one. */
function readWords(response: unknown): ScribeWord[] {
  const words = (response as { words?: unknown } | null)?.words;
  if (!Array.isArray(words)) throw new Error("The transcript has no words list");
  return words.map((word) => {
    const value = word as Partial<ScribeWord> | null;
    if (typeof value?.text !== "string" || typeof value.type !== "string") {
      throw new Error("The transcript has a word without text");
    }
    return {
      text: value.text,
      type: value.type,
      start: typeof value.start === "number" ? value.start : null,
      end: typeof value.end === "number" ? value.end : null,
      speaker_id: typeof value.speaker_id === "string" ? value.speaker_id : null,
    };
  });
}

const STRAY_MAX_WORDS = 10;
const STRAY_MAX_SHARE = 0.02;

/** The words with each stray speaker's words given to the speaker around them. */
function foldStrays(words: ScribeWord[], names: SpeakerNames): ScribeWord[] {
  const counts = new Map<string, number>();
  let total = 0;
  for (const word of words) {
    if (word.type !== "word") continue;
    total++;
    if (word.speaker_id !== null) counts.set(word.speaker_id, (counts.get(word.speaker_id) ?? 0) + 1);
  }
  const strayCount = (count: number) => count <= STRAY_MAX_WORDS && count <= total * STRAY_MAX_SHARE;
  const ranked = [...counts].sort((a, b) => b[1] - a[1]);
  // When the second speaker says as little as a stray, which of them is the real one is anyone's guess.
  if (ranked.length < 3 || strayCount(ranked[1]?.[1] ?? 0)) return words;
  const stray = new Set(ranked.slice(2).filter(([id, count]) => !Object.hasOwn(names, id) && strayCount(count)).map(([id]) => id));
  if (stray.size === 0) return words;
  // Words with no speaker count as a speaker here, so a stray after them stays in their turn.
  const kept = (word: ScribeWord) => word.type === "word" && (word.speaker_id === null || !stray.has(word.speaker_id));
  let owner = words.find(kept)?.speaker_id ?? null;
  return words.map((word) => {
    if (kept(word)) owner = word.speaker_id;
    return word.speaker_id !== null && stray.has(word.speaker_id) ? { ...word, speaker_id: owner } : word;
  });
}

/** A word, or the spacing and punctuation after it, with the speaker it is shown under. */
export interface LabelledWord {
  originalSpeakerId?: string;
  /** False for spacing and punctuation, which belong to the word before. */
  isWord: boolean;
  text: string;
  /** Seconds from the start of the recording, or null where Scribe gave none. */
  start: number | null;
  end: number | null;
  speakerId: string | null;
  speaker: string;
  label: string;
}

/**
 * The words of a stored Scribe response as the card shows them: sound tags
 * left out, strays folded unless `fold` is false, and each word labelled with
 * its speaker's name or number.
 */
export function labelledWords(response: unknown, names: SpeakerNames = {}, fold = true, edits?: TurnSpeakers): LabelledWord[] {
  const labels = new Map<string, string>();
  const label = (id: string | null) => {
    if (id === null) return "Unknown speaker";
    let number = labels.get(id);
    if (!number) {
      number = `Speaker ${labels.size + 1}`;
      labels.set(id, number);
    }
    return number;
  };
  const words = readWords(response);
  const labelled: LabelledWord[] = [];
  const protectedNames = edits ? Object.fromEntries(edits.detected.map(id => [id, ""])) : names;
  for (const word of fold ? foldStrays(words, protectedNames) : words) {
    if (word.type === "audio_event") continue;
    const previous = labelled.at(-1);
    if (word.type !== "word") {
      // Before the first word there is no turn to belong to.
      if (previous) labelled.push({ ...previous, isWord: false, text: word.text, start: word.start, end: word.end });
      continue;
    }
    const number = label(word.speaker_id);
    const speaker = word.speaker_id !== null && Object.hasOwn(names, word.speaker_id) ? names[word.speaker_id] as string : number;
    labelled.push({ isWord: true, text: word.text, start: word.start, end: word.end, speakerId: word.speaker_id, speaker, label: number });
  }
  if (edits) {
    const original = Array.from(wordTurns(labelled));
    if (turnBoundaries(original) !== edits.boundaries) throw new Error("The original transcript turns have changed");
    // All detected speakers already have numbers, so new speakers follow them.
    for (const { index, words } of original) {
      const id = edits.byTurn[index];
      if (id === undefined) continue;
      const number = label(id);
      const speaker = Object.hasOwn(names, id) ? names[id] as string : number;
      for (const word of words) {
        if (word.speakerId === null) throw new Error("Missing original speaker");
        word.originalSpeakerId = word.speakerId;
        word.speakerId = id;
        word.speaker = speaker;
        word.label = number;
      }
    }
    if (edits.batches) return correctedWords(original, edits.batches);
  }
  return labelled;
}

/** Track the source word for each displayed character so Compare keeps the
 * times of untouched words. A replacement spans the original phrase's audio. */
function correctedWords(turns: { text: string; words: LabelledWord[] }[], batches: NonNullable<TurnSpeakers["batches"]>) {
  type Origin = { word: LabelledWord; initial: boolean };
  const origins = new Map<number, Origin[]>();
  for (const { find, replace, startsByTurn } of batches) {
    for (const [index, starts] of Object.entries(startsByTurn)) {
      const turn = turns[Number(index)];
      let source = origins.get(Number(index));
      if (!source) {
        // Match wordTurns' trimming and whitespace collapse, even inside a single Scribe word.
        source = [];
        let space = true;
        for (const word of turn.words) {
          for (let i = 0; i < word.text.length; i++) {
            const next = /\s/.test(word.text[i]);
            if (!space || !next) source.push({ word, initial: i === 0 && word.isWord });
            space = next;
          }
        }
      }
      let text = "";
      const next: Origin[] = [];
      let cursor = 0;
      for (const start of starts) {
        if (start < cursor || !turn.text.startsWith(find, start)) throw new Error("The corrected transcript words have changed");
        text += turn.text.slice(cursor, start) + replace;
        for (let i = cursor; i < start; i++) next.push(source[i]);
        cursor = start + find.length;
        const word = { ...source[start].word, end: source[cursor - 1].word.end };
        for (let i = 0; i < replace.length; i++) next.push({ word, initial: i === 0 && source[start].initial });
      }
      for (let i = cursor; i < turn.text.length; i++) next.push(source[i]);
      turn.text = text + turn.text.slice(cursor);
      origins.set(Number(index), next);
    }
  }
  return turns.flatMap(({ text, words }, index) => {
    const source = origins.get(index);
    if (!source) return words;
    // Adjacent words may have no spacing token. Keep those boundaries as well.
    const result: LabelledWord[] = [];
    for (let start = 0; start < text.length;) {
      let end = start + 1;
      const isWord = text[start] !== " ";
      while (isWord && end < text.length && text[end] !== " " && !source[end].initial) end++;
      result.push({
        ...source[start].word, text: text.slice(start, end), isWord,
        start: start === 0 ? words[0].start : source[start].word.start,
        end: source[end - 1].word.end,
      });
      start = end;
    }
    return result;
  });
}

/** Preserve the original turns even when adjacent turns now have the same speaker. */
function* wordTurns(words: readonly LabelledWord[]) {
  let index = 0;
  let start = 0;
  for (let i = 0; i < words.length;) {
    const first = words[i];
    if (!first) break;
    let end = i + 1;
    while (end < words.length) {
      const next = words[end];
      if (next?.isWord && (next.originalSpeakerId ?? next.speakerId) !== (first.originalSpeakerId ?? first.speakerId)) break;
      end++;
    }
    const group = words.slice(i, end);
    start = first.start ?? start;
    const text = group.map(word => word.text).join("").replace(/\s+/g, " ").trim();
    if (text) yield { index: index++, first, speakerId: first.speakerId, words: group, start, text };
    i = end;
  }
}

/**
 * The turns of a stored Scribe response, labelled with `names`. `fold: false`
 * renders as transcripts were written before strays were folded.
 */
export function renderTurns(response: unknown, startedAt: string, timeZone: string, names: SpeakerNames = {}, fold = true, edits?: TurnSpeakers): Turn[] {
  const clock = wallClock(startedAt, timeZone);
  return Array.from(wordTurns(labelledWords(response, names, fold, edits)), ({ first, start, text }) => ({
    speakerId: first.speakerId, speaker: first.speaker, label: first.label,
    ...(first.originalSpeakerId !== undefined && { originalSpeakerId: first.originalSpeakerId }),
    start, text, time: clock(start),
  }));
}

/** The text stored in `events.content`. */
export function renderContent(turns: readonly Turn[]): string {
  return turns.map((turn) => `${turn.time} ${turn.speaker}: ${turn.text}`).join("\n");
}
