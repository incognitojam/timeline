/**
 * Turns a Scribe response into speaker turns, and the turns into the text
 * stored in `events.content`: one line per turn, with the wall-clock time and
 * the speaker, which keeps it short for LLM tools. The card shows the turns.
 *
 * Speakers are Scribe's `speaker_id`s, numbered "Speaker 1", "Speaker 2"… in
 * the order they first speak, unless the owner has named them.
 *
 * Every run asks Scribe for two speakers, but that is only a hint, and Scribe
 * sometimes splits a few words of a call off into a speaker of their own. A
 * speaker beyond the two who say most is folded when they say at most
 * STRAY_MAX_WORDS words and at most STRAY_MAX_SHARE of the call's: their words
 * go to the speaker talking before them (an unknown one included), or after
 * them at the very start. A lopsided call keeps both its speakers, and
 * nothing is folded when the second speaker says as little as a stray. A third
 * person who says only a word or two on a long call is folded too, and a
 * folded speaker cannot be named; a speaker the owner named before is never
 * folded.
 */

/** Names the owner gave Scribe's speakers, by `speaker_id`. */
export type SpeakerNames = Record<string, string>;

export interface Turn {
  /** Scribe's `speaker_id`, or null for words it gave none. */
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

interface ScribeWord {
  text: string;
  start: number | null;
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

/**
 * The turns of a stored Scribe response, labelled with `names`. `fold: false`
 * renders as transcripts were written before strays were folded.
 */
export function renderTurns(response: unknown, startedAt: string, timeZone: string, names: SpeakerNames = {}, fold = true): Turn[] {
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone });
  const origin = Date.parse(startedAt);
  if (Number.isNaN(origin)) throw new Error("The recording has no start time");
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
  const turns: { speakerId: string | null; speaker: string; label: string; start: number; parts: string[] }[] = [];
  for (const word of fold ? foldStrays(words, names) : words) {
    if (word.type === "audio_event") continue;
    const current = turns.at(-1);
    if (word.type !== "word") {
      current?.parts.push(word.text);
      continue;
    }
    // Turns follow Scribe's speakers, so two speakers given one name stay apart.
    if (current && current.speakerId === word.speaker_id) {
      current.parts.push(word.text);
    } else {
      const number = label(word.speaker_id);
      const speaker = word.speaker_id !== null && Object.hasOwn(names, word.speaker_id) ? names[word.speaker_id] as string : number;
      turns.push({ speakerId: word.speaker_id, speaker, label: number, start: word.start ?? current?.start ?? 0, parts: [word.text] });
    }
  }
  return turns
    .map((turn) => ({
      speakerId: turn.speakerId,
      speaker: turn.speaker,
      label: turn.label,
      start: turn.start,
      time: clock.format(new Date(origin + turn.start * 1000)),
      text: turn.parts.join("").replace(/\s+/g, " ").trim(),
    }))
    .filter((turn) => turn.text !== "");
}

/** The text stored in `events.content`. */
export function renderContent(turns: readonly Turn[]): string {
  return turns.map((turn) => `${turn.time} ${turn.speaker}: ${turn.text}`).join("\n");
}
