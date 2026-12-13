/**
 * Prepares a recording for Scribe: decodes the original audio to 16-bit PCM,
 * refuses digital silence, levels the volume when asked, and encodes FLAC to
 * upload. Decoding and encoding use macOS's built-in afconvert; there is no
 * converter on other systems. Levelling uses Homebrew's ffmpeg, where it is
 * installed. The stored original is only ever read.
 *
 * Errors never quote either tool's output, which names the file.
 */
import { existsSync } from "node:fs";
import { backgroundCommand } from "../../../lib/background-priority";

const AFCONVERT_TIMEOUT_MS = 10 * 60_000;
const FFMPEG_TIMEOUT_MS = 10 * 60_000;
/** Where Homebrew installs ffmpeg on Apple silicon and on Intel Macs. */
const FFMPEG_PATHS = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
export const FFMPEG_MISSING = "Levelling needs ffmpeg on the Timeline host (brew install ffmpeg)";

/**
 * Adaptive volume levelling, which lifts the quieter side of a mono call
 * frame by frame. These are the settings it was measured with before being
 * offered; a run records the filter it was made with.
 */
export const LEVELLING_FILTER = "dynaudnorm=f=150:g=7:p=0.85:m=12:r=0.15:b=1";

/** How a run's audio was prepared before it was sent, as stored with the run. */
export type Preparation = { audio: "original" } | { audio: "levelled"; filter: string };

export function preparationFor(audio: "original" | "levelled"): Preparation {
  return audio === "levelled" ? { audio, filter: LEVELLING_FILTER } : { audio };
}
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
  ffmpegPath?: string;
  /** Decodes `input` to a mono 16-bit little-endian PCM WAV at `output`. */
  toWav(input: string, output: string, signal: AbortSignal): Promise<void>;
  /** Encodes the WAV at `input` as FLAC at `output`. */
  toFlac(input: string, output: string, signal: AbortSignal): Promise<void>;
  /** Levels the WAV at `input` into a 16-bit WAV at `output` with LEVELLING_FILTER, or null where ffmpeg is not installed. */
  level: ((input: string, output: string, signal: AbortSignal) => Promise<void>) | null;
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

/** Levels with the ffmpeg at `path`. */
export function ffmpegLeveller(path: string): NonNullable<AudioTools["level"]> {
  return async (input, output, signal) => {
    const args: [string, ...string[]] = [path, "-nostdin", "-hide_banner", "-loglevel", "error", "-i", input, "-af", LEVELLING_FILTER, "-ac", "1", "-c:a", "pcm_s16le", "-y", output];
    const proc = Bun.spawn(backgroundCommand(args), { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: FFMPEG_TIMEOUT_MS, signal });
    const code = await proc.exited;
    if (code !== 0) throw new AudioError(`ffmpeg could not level the recording (exit ${proc.signalCode ?? code})`);
  };
}

/** Looked for on each use, so installing ffmpeg needs no restart. */
function afconvertTools(): AudioTools {
  const ffmpeg = FFMPEG_PATHS.find((path) => existsSync(path));
  return {
    ffmpegPath: ffmpeg,
    toWav: (input, output, signal) => afconvert(["-f", "WAVE", "-d", "LEI16", "-c", "1", input, output], "decode", signal),
    toFlac: (input, output, signal) => afconvert(["-f", "flac", "-d", "flac", input, output], "encode", signal),
    level: ffmpeg ? ffmpegLeveller(ffmpeg) : null,
  };
}

let override: AudioTools | null | undefined;

/** Replaces the converter, for tests and for exercising the flow off macOS. Undefined restores it. */
export function setAudioToolsOverride(tools: AudioTools | null | undefined): void {
  override = tools;
}

/** The converter, or null where Timeline cannot convert audio. */
export function audioTools(): AudioTools | null {
  if (override !== undefined) return override;
  return process.platform === "darwin" ? afconvertTools() : null;
}

// KSDATAFORMAT_SUBTYPE_PCM in WAV byte order.
const PCM_SUBTYPE = Buffer.from("0100000000001000800000aa00389b71", "hex");

function isPcm16(fmt: DataView): boolean {
  if (fmt.byteLength < 16 || fmt.getUint16(14, true) !== 16) return false;
  const format = fmt.getUint16(0, true);
  if (format === 1) return true;
  // WAVE_FORMAT_EXTENSIBLE carries the actual encoding in a subtype GUID.
  if (format !== 0xfffe || fmt.byteLength < 40) return false;
  const extra = fmt.getUint16(16, true);
  return extra >= 22 && 18 + extra <= fmt.byteLength && fmt.getUint16(18, true) === 16
    && PCM_SUBTYPE.equals(new Uint8Array(fmt.buffer, fmt.byteOffset + 24, 16));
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
      pcm16 = at + 8 + size <= header.length && isPcm16(new DataView(header.buffer, header.byteOffset + at + 8, size));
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
