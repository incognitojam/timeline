/**
 * Prepares a recording for Scribe: decodes the AMR original to 16-bit PCM,
 * refuses digital silence, and encodes FLAC to upload. All with macOS's
 * built-in afconvert; there is no converter on other systems.
 *
 * Errors never quote afconvert's output, which names the file.
 */
import { backgroundCommand } from "../../../lib/background-priority";

const AFCONVERT_TIMEOUT_MS = 10 * 60_000;
/** Below −80 dBFS, the peak of the files Cube wrote when it recorded nothing. */
export const SILENCE_PEAK = Math.floor(32768 * 10 ** (-80 / 20));

/** A failure preparing the audio, whose message is safe to show and store. */
export class AudioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioError";
  }
}

export interface AudioTools {
  /** Decodes `input` to a mono 16-bit little-endian PCM WAV at `output`. */
  toWav(input: string, output: string, signal: AbortSignal): Promise<void>;
  /** Encodes the WAV at `input` as FLAC at `output`. */
  toFlac(input: string, output: string, signal: AbortSignal): Promise<void>;
}

async function afconvert(args: string[], step: string, signal: AbortSignal): Promise<void> {
  const proc = Bun.spawn(backgroundCommand(["afconvert", ...args]), {
    stdout: "ignore",
    stderr: "ignore",
    timeout: AFCONVERT_TIMEOUT_MS,
    signal,
  });
  const code = await proc.exited;
  if (code !== 0) throw new AudioError(`afconvert could not ${step} the recording (exit ${proc.signalCode ?? code})`);
}

const afconvertTools: AudioTools = {
  toWav: (input, output, signal) => afconvert(["-f", "WAVE", "-d", "LEI16", "-c", "1", input, output], "decode", signal),
  toFlac: (input, output, signal) => afconvert(["-f", "flac", "-d", "flac", input, output], "encode", signal),
};

let override: AudioTools | null | undefined;

/** Replaces the converter, for tests and for exercising the flow off macOS. Undefined restores it. */
export function setAudioToolsOverride(tools: AudioTools | null | undefined): void {
  override = tools;
}

/** The converter, or null where Timeline cannot convert audio. */
export function audioTools(): AudioTools | null {
  if (override !== undefined) return override;
  return process.platform === "darwin" ? afconvertTools : null;
}

function findDataChunk(header: Uint8Array): { offset: number; size: number } {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const tag = (at: number) => String.fromCharCode(...header.subarray(at, at + 4));
  if (header.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new AudioError("The decoded audio is not a WAV file");
  let at = 12;
  let pcm16 = false;
  while (at + 8 <= header.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt ") {
      pcm16 = view.getUint16(at + 8, true) === 1 && view.getUint16(at + 22, true) === 16;
    } else if (id === "data") {
      if (!pcm16) throw new AudioError("The decoded audio is not 16-bit PCM");
      return { offset: at + 8, size };
    }
    at += 8 + size + (size % 2);
  }
  throw new AudioError("The decoded audio has no data");
}

/** The largest absolute sample in a 16-bit PCM WAV, read as a stream. */
export async function wavPeak(path: string): Promise<number> {
  const file = Bun.file(path);
  const { offset, size } = findDataChunk(new Uint8Array(await file.slice(0, 65_536).arrayBuffer()));
  let peak = 0;
  let carry: number | null = null;
  for await (const chunk of file.slice(offset, offset + size).stream()) {
    let at = 0;
    if (carry !== null && chunk.length > 0) {
      const sample = ((chunk[0] << 8) | carry) << 16 >> 16;
      peak = Math.max(peak, Math.abs(sample));
      carry = null;
      at = 1;
    }
    for (; at + 1 < chunk.length; at += 2) {
      const sample = ((chunk[at + 1] << 8) | chunk[at]) << 16 >> 16;
      const magnitude = sample < 0 ? -sample : sample;
      if (magnitude > peak) peak = magnitude;
    }
    if (at < chunk.length) carry = chunk[at];
  }
  return peak;
}
