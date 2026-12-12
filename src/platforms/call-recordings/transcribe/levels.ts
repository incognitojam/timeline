/** Limit decoding to the first five minutes even for long calls. */
export async function suggestLevelling(ffmpeg: string, path: string, signal: AbortSignal): Promise<boolean> {
  const proc = Bun.spawn([ffmpeg, "-nostdin", "-xerror", "-protocol_whitelist", "file", "-f", "amr", "-i", path,
    "-t", "300", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000, signal,
  });
  const bytes = await new Response(proc.stdout).arrayBuffer();
  return await proc.exited === 0 && !signal.aborted && largeSpeechGap(new Int16Array(bytes));
}

const FRAME = 240; // 30 ms at 8 kHz

/** Look for pitch periods around 80–330 Hz by normalized autocorrelation. */
function periodic(pcm: Int16Array, start: number): boolean {
  let energy = 0;
  for (let i = start + 100; i < start + FRAME; i += 4) energy += pcm[i] ** 2;
  for (let lag = 24; lag <= 100; lag++) {
    let dot = 0;
    let shifted = 0;
    for (let i = start + 100; i < start + FRAME; i += 4) {
      dot += pcm[i] * pcm[i - lag];
      shifted += pcm[i - lag] ** 2;
    }
    if (dot > 0 && dot * dot > 0.55 ** 2 * energy * shifted) return true;
  }
  return false;
}

function median(sorted: number[]): number {
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function largeSpeechGap(pcm: Int16Array): boolean {
  const levels: number[] = [];
  for (let start = 0; start + FRAME <= pcm.length; start += FRAME) {
    let sum = 0;
    for (let i = start; i < start + FRAME; i++) sum += pcm[i] ** 2;
    levels.push(20 * Math.log10(Math.max(0.5, Math.floor(Math.sqrt(sum / FRAME))) / 32768));
  }
  if (levels.length < 40) return false;
  const floor = [...levels].sort((a, b) => a - b)[Math.floor((levels.length - 1) / 10)];
  const voiced = levels.map((db, i) => db >= Math.max(-75, floor + 6) && periodic(pcm, i * FRAME));
  const sorted = levels.filter((_, i) => voiced[i]).sort((a, b) => a - b);
  if (sorted.length < 40) return false;

  let split = median(sorted);
  let low: number[] = [];
  let high: number[] = [];
  for (let step = 0; step < 12; step++) {
    if (step) split = (mean(low) + mean(high)) / 2;
    const at = sorted.findIndex(db => db > split);
    if (at < 10 || sorted.length - at < 10) return false;
    low = sorted.slice(0, at);
    high = sorted.slice(at);
  }
  // Provisional threshold. Require sustained evidence on both sides, not scattered peaks.
  if (median(high) - median(low) < 38) return false;
  const counts = [0, 0];
  let run = 0;
  let previous = -1;
  for (let i = 0; i < levels.length; i++) {
    const side = voiced[i] ? Number(levels[i] > split) : -1;
    run = side === previous ? run + 1 : 1;
    if (side >= 0 && run >= 3) counts[side] += run === 3 ? 3 : 1;
    previous = side;
  }
  return counts.every(count => count >= 30);
}
