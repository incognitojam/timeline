/** An absent id opens the library. An invalid id must never do that. */
export function parseRecordingId(value: string | string[] | undefined) {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.length !== 1) return null;
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

export interface RecordingSummary {
  id: number;
  source: "call-recordings" | "pixel-recorder";
  timestamp: string;
  title: string | null;
  duration_ms: number | null;
  people: string | null;
  contacts: { id: number; name: string }[];
  transcribed: boolean;
  transcribing: boolean;
  app: string | null;
  playable: boolean;
  unplayable: string | null;
}

export interface RecordingsPage {
  recordings: RecordingSummary[];
  nextCursor: string | null;
}

/** The recording's wall clock, as `HH:MM` or with `seconds` as `HH:MM:SS`. */
export function wallClock(startedAt: string, timeZone: string, seconds = false): (offset: number) => string {
  const format = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hourCycle: "h23", timeZone });
  const origin = Date.parse(startedAt);
  if (Number.isNaN(origin)) throw new Error("The recording has no start time");
  return (offset) => format.format(new Date(origin + offset * 1000));
}
