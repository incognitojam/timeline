/**
 * Turns a Scribe response into speaker turns, and the turns into the text
 * stored in `events.content`: one line per turn, with the wall-clock time and
 * the speaker, which keeps it short for LLM tools. The card shows the turns.
 *
 * Speakers are Scribe's `speaker_id`s, numbered "Speaker 1", "Speaker 2"… in
 * the order they first speak, unless the owner has named them.
 */

/** Names the owner gave Scribe's speakers, by `speaker_id`. */
export type SpeakerNames = Record<string, string>;

export interface Turn {
  /** Scribe's `speaker_id`, or null for words it gave none. */
  speakerId: string | null;
  /** The speaker's name, or "Speaker N" while unnamed. */
  speaker: string;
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

export function renderTurns(response: unknown, startedAt: string, timeZone: string, names: SpeakerNames = {}): Turn[] {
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
    return Object.hasOwn(names, id) ? names[id] as string : number;
  };

  const turns: { speakerId: string | null; speaker: string; start: number; parts: string[] }[] = [];
  for (const word of readWords(response)) {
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
      turns.push({ speakerId: word.speaker_id, speaker: label(word.speaker_id), start: word.start ?? current?.start ?? 0, parts: [word.text] });
    }
  }
  return turns
    .map((turn) => ({
      speakerId: turn.speakerId,
      speaker: turn.speaker,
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
