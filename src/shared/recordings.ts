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
