import { expect, test } from "bun:test";
import { largeSpeechGap } from "./levels";

/** Alternating pitched syllables with harmonics, changing pitch and pauses. */
function call(quiet: number, noisy = false) {
  let phase = 0;
  let seed = 42;
  return Int16Array.from({ length: 8000 * 12 }, (_, i) => {
    const second = Math.floor(i / 8000);
    const t = (i % 3200) / 8000;
    if (t > 0.3) return 0;
    phase += 2 * Math.PI * ((second % 2 ? 130 : 210) + 70 * t) / 8000;
    const amplitude = second % 2 ? 15000 : quiet;
    seed = Math.imul(1664525, seed) + 1013904223 | 0;
    const wave = noisy ? seed / 2 ** 31 : Math.sin(phase) + 0.3 * Math.sin(3 * phase);
    return amplitude * wave * Math.sin(Math.PI * t / 0.3);
  });
}

test("a large gap between sustained speech levels, not balanced turns or pauses", () => {
  expect(largeSpeechGap(call(100))).toBe(true);
  expect(largeSpeechGap(call(400))).toBe(false);
  expect(largeSpeechGap(call(12000))).toBe(false);
  expect(largeSpeechGap(call(0))).toBe(false);
});

test("silence, insufficient speech, noise and isolated peaks give no hint", () => {
  expect(largeSpeechGap(new Int16Array(80000))).toBe(false);
  expect(largeSpeechGap(call(100).slice(0, 9000))).toBe(false);
  expect(largeSpeechGap(call(100, true))).toBe(false);
  const spikes = new Int16Array(240 * 200);
  for (let i = 0; i < spikes.length; i++) {
    const frame = Math.floor(i / 240);
    if (frame % 5 !== 0) spikes[i] = (frame % 5 === 1 ? 15000 : 100) * Math.sin(i / 8);
  }
  expect(largeSpeechGap(spikes)).toBe(false);
});
