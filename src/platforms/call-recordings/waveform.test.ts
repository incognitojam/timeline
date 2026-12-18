import { expect, test } from "bun:test";
import { analyseWaveform } from "./waveform";

function add(pcm: Int16Array, startMs: number, durationMs: number, ...hz: number[]) {
  for (const f of hz) {
    for (let i = 0; i < durationMs * 8; i++) pcm[startMs * 8 + i] += Math.sin(2 * Math.PI * f * i / 8000) * 12000 / hz.length;
  }
}

test("bins the original amplitude including the final partial frame", async () => {
  const pcm = new Int16Array(8001);
  pcm[0] = -32768;
  pcm[8000] = 16384;
  const { peaks, durationMs, markers } = await analyseWaveform(pcm);
  expect(durationMs).toBe(1001);
  expect(peaks).toHaveLength(512);
  expect(peaks[0]).toBe(1);
  expect(peaks[511]).toBe(0.5);
  expect(peaks.slice(1, -1).every(p => p === 0)).toBe(true);
  expect(markers).toEqual([]);
});

test("groups nearby keypad tones without exposing individual keys, rejecting short and off-frequency tones", async () => {
  const pcm = new Int16Array(6 * 8000);
  add(pcm, 100, 100, 770, 1209);
  add(pcm, 600, 100, 852, 1477);
  add(pcm, 2500, 100, 697, 1336);
  add(pcm, 3000, 40, 770, 1336);
  add(pcm, 4000, 200, 852);
  add(pcm, 5000, 200, 770 * 1.047, 1209 * 1.047);
  expect((await analyseWaveform(pcm)).markers).toEqual([
    { kind: "keypad", startMs: 100, endMs: 700 },
    { kind: "keypad", startMs: 2500, endMs: 2600 },
  ]);
});

test("recognises a double ring and a later keypad interaction in time order", async () => {
  const pcm = new Int16Array(8 * 8000);
  for (const ms of [100, 3100, 6100]) {
    add(pcm, ms, 400, 400, 450);
    add(pcm, ms + 600, 400, 400, 450);
  }
  add(pcm, 7500, 100, 941, 1336);
  expect((await analyseWaveform(pcm)).markers).toEqual([
    { kind: "ringing", startMs: 100, endMs: 7100 },
    { kind: "keypad", startMs: 7500, endMs: 7600 },
  ]);
});

test("recognises both single-frequency and dual-frequency single rings", async () => {
  const pcm = new Int16Array(16 * 8000);
  for (const ms of [0, 5000]) add(pcm, ms, 1000, 425);
  for (const ms of [7500, 13500]) add(pcm, ms, 2000, 440, 480);
  expect((await analyseWaveform(pcm)).markers).toEqual([
    { kind: "ringing", startMs: 0, endMs: 6000 },
    { kind: "ringing", startMs: 7500, endMs: 15500 },
  ]);
});

test("ignores busy and dial tones, a single ring and rhythmic speech-like harmonics", async () => {
  const pcm = new Int16Array(54 * 8000);
  for (let ms = 0; ms < 5000; ms += 750) add(pcm, ms, 375, 400);
  add(pcm, 6000, 1000, 425);
  for (let ms = 8000; ms < 39800; ms += 200) {
    const pitch = 100 + Math.floor(ms / 200) % 15 * 9;
    add(pcm, ms, 160, pitch, pitch * 2, pitch * 3, pitch * 4, pitch * 5);
  }
  add(pcm, 41000, 12000, 350, 440);
  expect((await analyseWaveform(pcm)).markers).toEqual([]);
});

test("yields during long calls and honours cancellation", async () => {
  const controller = new AbortController();
  const result = analyseWaveform(new Int16Array(30 * 8000), controller.signal);
  controller.abort();
  await expect(result).rejects.toThrow();
});
