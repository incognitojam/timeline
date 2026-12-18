export interface CallMarker {
  kind: "keypad" | "ringing";
  startMs: number;
  endMs: number;
}

export interface CallWaveform {
  durationMs: number;
  peaks: number[];
  markers: CallMarker[];
}
