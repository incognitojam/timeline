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
