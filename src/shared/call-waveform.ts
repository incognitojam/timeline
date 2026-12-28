export const CALL_MARKER_KINDS = ["keypad", "ringing"] as const;

export interface CallMarker {
  kind: (typeof CALL_MARKER_KINDS)[number];
  startMs: number;
  endMs: number;
}

export interface CallWaveform {
  durationMs: number;
  peaks: number[];
  markers: CallMarker[];
}
