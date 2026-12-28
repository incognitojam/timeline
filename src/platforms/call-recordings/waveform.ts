import type { CallMarker, CallWaveform } from "../../shared/call-waveform";

/**
 * Saved results are reused only at this version. Raise it when a change here or
 * to decode() in waveform-api.ts would give the same recording a different result.
 */
export const WAVEFORM_VERSION = 1;
export const PEAK_COUNT = 512;
export const SAMPLES_PER_MS = 8;
const FLOOR = 108; // ~−70 dBFS mean square at 16-bit scale.
const HOP = 20;
const FRAME = 2 * HOP * SAMPLES_PER_MS;
const coefficient = (hz: number) => 2 * Math.cos(2 * Math.PI * hz / (1000 * SAMPLES_PER_MS));
const low = [697, 770, 852, 941].map(coefficient);
const high = [1209, 1336, 1477, 1633].map(coefficient);
const rings = [400, 425, 440, 450, 480].map(coefficient);

function energy(pcm: Int16Array, start: number, size: number) {
  let sum = 0;
  for (let i = start; i < start + size; i++) sum += pcm[i] ** 2;
  return sum;
}

// Goertzel projection, scaled to the same units as the frame's total energy.
function tone(pcm: Int16Array, start: number, size: number, c: number) {
  let a = 0;
  let b = 0;
  for (let i = start; i < start + size; i++) {
    const next = pcm[i] + c * a - b;
    b = a;
    a = next;
  }
  return (a * a + b * b - c * a * b) * (2 / size);
}

function strongest(pcm: Int16Array, start: number, bank: number[]) {
  let best = 0;
  for (const c of bank) best = Math.max(best, tone(pcm, start, FRAME, c));
  return best;
}

function append(markers: CallMarker[], marker: CallMarker, gap: number) {
  const last = markers.at(-1);
  if (last && marker.startMs <= last.endMs + gap) last.endMs = Math.max(last.endMs, marker.endMs);
  else markers.push(marker);
}

// Require two cycles: a UK-style double ring or a longer single ring, each
// separated by its expected pause. A busy signal is also highly tonal.
function ringback(bursts: CallMarker[]) {
  const matches: CallMarker[] = [];
  const length = (b: CallMarker) => b.endMs - b.startMs;
  const short = (b: CallMarker) => length(b) >= 280 && length(b) <= 520;
  const long = (b: CallMarker) => length(b) >= 660 && length(b) <= 2500;
  const pair = (a: CallMarker, b: CallMarker) =>
    short(a) && short(b) && b.startMs - a.endMs >= 80 && b.startMs - a.endMs <= 320;
  for (let i = 1; i < bursts.length; i++) {
    const a = bursts[i - 1];
    const b = bursts[i];
    const pause = b.startMs - a.endMs;
    if (long(a) && long(b) && pause >= 2600 && pause <= 5400 && Math.abs(length(a) - length(b)) <= 400) {
      append(matches, { ...a, endMs: b.endMs }, 0);
    } else if (i >= 2 && i + 1 < bursts.length && pause >= 1600 && pause <= 2400 &&
        pair(bursts[i - 2], a) && pair(b, bursts[i + 1])) {
      append(matches, { ...bursts[i - 2], endMs: bursts[i + 1].endMs }, 0);
    }
  }
  return matches;
}

/** 8 kHz mono signed PCM16. Analyse locally without identifying individual keys. */
export async function analyseWaveform(pcm: Int16Array, signal?: AbortSignal): Promise<CallWaveform> {
  signal?.throwIfAborted();
  const peaks = Array<number>(PEAK_COUNT).fill(0);
  const keypad: CallMarker[] = [];
  const bursts: CallMarker[] = [];
  let previousKeypad = false;
  for (let start = 0; start < pcm.length; start += HOP * SAMPLES_PER_MS) {
    const ms = start / SAMPLES_PER_MS;
    if (ms && ms % 10000 === 0) {
      await Bun.sleep(0);
      signal?.throwIfAborted();
    }
    for (let i = start; i < Math.min(pcm.length, start + HOP * SAMPLES_PER_MS); i++) {
      const bin = Math.floor(i * peaks.length / pcm.length);
      peaks[bin] = Math.max(peaks[bin], Math.abs(pcm[i]) / 32768);
    }
    if (start + FRAME > pcm.length) continue;
    const total = energy(pcm, start, FRAME);
    if (total < FRAME * FLOOR) {
      previousKeypad = false;
      continue;
    }
    const row = strongest(pcm, start, low);
    const column = row > total * 0.105 ? strongest(pcm, start, high) : 0;
    const pressed = column > total * 0.105 && row + column >= total * 0.72;
    if (pressed && previousKeypad) append(keypad, { kind: "keypad", startMs: ms - HOP, endMs: ms + 2 * HOP }, 1500);
    previousKeypad = pressed;
    const [uk, single, us, ukHigh, usHigh] = rings.map(c => tone(pcm, start, FRAME, c));
    if (Math.max(uk + ukHigh, single, us + usHigh) >= total * 0.68) {
      append(bursts, { kind: "ringing", startMs: ms, endMs: ms + 2 * HOP }, 40);
    }
  }
  const markers = [...keypad, ...ringback(bursts)].sort((a, b) => a.startMs - b.startMs);
  return { durationMs: Math.ceil(pcm.length / SAMPLES_PER_MS), peaks, markers: markers.slice(0, 256) };
}
