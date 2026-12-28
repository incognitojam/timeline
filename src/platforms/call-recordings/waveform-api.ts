import { z } from "zod";
import { getAppStateDb } from "../../db/app-state";
import { hiddenEventExclusionClause } from "../../db/events";
import type { QueryExecutor } from "../../db/pool";
import { computeHash, getAbsolutePath } from "../../media/storage";
import { CALL_MARKER_KINDS, type CallWaveform } from "../../shared/call-waveform";
import { audioTools } from "./transcribe/audio";
import { analyseWaveform, PEAK_COUNT, SAMPLES_PER_MS, WAVEFORM_VERSION } from "./waveform";

const MAX_DURATION_MS = 2 * 60 * 60_000;
let analysing = false;

function original(db: QueryExecutor, id: number) {
  return db.get<{ storage_path: string; content_hash: string; duration_ms: number }>(`
    SELECT a.storage_path, a.content_hash, e.duration_ms
    FROM events e JOIN attachments a ON a.event_id = e.id
    WHERE e.id = ? AND e.source = 'call-recordings' AND e.source_deleted_observed_at IS NULL
      AND a.source = e.source AND a.status = 'stored' AND a.mime_type IN ('audio/amr', 'audio/amr-wb')
      AND a.storage_path IS NOT NULL AND a.content_hash IS NOT NULL AND e.duration_ms > 0
      AND ${hiddenEventExclusionClause("e")}
    ORDER BY a.id LIMIT 1`, id);
}

function unavailable() {
  return Response.json({ error: "No local recording available" }, { status: 404 });
}

function invalidAudio() {
  return Response.json({ error: "Could not decode the whole recording" }, { status: 415 });
}

const savedWaveform: z.ZodType<CallWaveform> = z.object({
  durationMs: z.number().positive(),
  peaks: z.array(z.number().min(0).max(1)).length(PEAK_COUNT),
  markers: z.array(z.object({ kind: z.enum(CALL_MARKER_KINDS), startMs: z.number().min(0), endMs: z.number() })),
}).refine(({ durationMs, markers }) => markers.every(m => m.startMs < m.endMs && m.endMs <= durationMs));

function readSaved(contentHash: string): CallWaveform | null {
  try {
    const row = getAppStateDb()
      .query<{ waveform: string }, [string, number]>("SELECT waveform FROM recording_waveforms WHERE content_hash = ? AND version = ?")
      .get(contentHash, WAVEFORM_VERSION);
    return row && savedWaveform.parse(JSON.parse(row.waveform));
  } catch (error) {
    console.error("[call-recordings] Could not read a saved waveform; analysing the recording again:", error);
    return null;
  }
}

function save(contentHash: string, waveform: CallWaveform): void {
  try {
    getAppStateDb().run(`
      INSERT INTO recording_waveforms (content_hash, version, waveform) VALUES (?, ?, ?)
      ON CONFLICT(content_hash) DO UPDATE SET version = excluded.version, waveform = excluded.waveform`,
      [contentHash, WAVEFORM_VERSION, JSON.stringify(waveform)]);
  } catch (error) {
    console.error("[call-recordings] Could not save a waveform; the next view will analyse the recording again:", error);
  }
}

// Pipe only the verified original. The importer counted the 20 ms frames,
// so we can fill one exact-sized PCM buffer and reject partial decodes.
async function decode(ffmpeg: string, bytes: Uint8Array, durationMs: number, signal: AbortSignal) {
  const pcm = new Int16Array(durationMs * SAMPLES_PER_MS);
  const output = new Uint8Array(pcm.buffer);
  const proc = Bun.spawn([ffmpeg, "-nostdin", "-xerror", "-protocol_whitelist", "pipe", "-f", "amr", "-i", "pipe:0",
    "-ac", "1", "-ar", String(1000 * SAMPLES_PER_MS), "-f", "s16le", "pipe:1"], {
    stdin: bytes, stdout: "pipe", stderr: "ignore", signal, killSignal: "SIGKILL",
  });
  let offset = 0;
  try {
    for await (const chunk of proc.stdout) {
      if (offset + chunk.length > output.length) return null;
      output.set(chunk, offset);
      offset += chunk.length;
    }
    return await proc.exited === 0 && offset === output.length ? pcm : null;
  } finally {
    if (proc.exitCode === null && !proc.killed) proc.kill("SIGKILL");
    await proc.exited;
  }
}

export async function recordingWaveformResponse(db: QueryExecutor, id: number, request: AbortSignal): Promise<Response> {
  const row = await original(db, id);
  if (!row) return unavailable();
  if (row.duration_ms > MAX_DURATION_MS) {
    return Response.json({ error: "Waveforms are available for calls up to two hours" }, { status: 413 });
  }
  const saved = readSaved(row.content_hash);
  // A different length means the event changed, so check it against the audio again.
  if (saved?.durationMs === row.duration_ms) return Response.json(saved);

  const ffmpeg = audioTools()?.ffmpegPath;
  if (!ffmpeg) return Response.json({ error: "Waveforms need ffmpeg on the Timeline host" }, { status: 503 });
  if (analysing) {
    return Response.json({ error: "Another waveform is loading" }, { status: 503, headers: { "Retry-After": "2" } });
  }

  // Two hours of mono PCM occupy 110 MiB. Keep only one decode in flight.
  analysing = true;
  const signal = AbortSignal.any([request, AbortSignal.timeout(25_000)]);
  try {
    const file = Bun.file(await getAbsolutePath(row.storage_path));
    if (!await file.exists()) return unavailable();
    // At most 61 bytes per 20 ms AMR-WB frame, plus the file header.
    if (file.size > 9 + 61 * (row.duration_ms / 20)) return invalidAudio();
    const bytes = await file.bytes();
    if (computeHash(bytes) !== row.content_hash) return unavailable();
    signal.throwIfAborted();

    const pcm = await decode(ffmpeg, bytes, row.duration_ms, signal);
    signal.throwIfAborted();
    if (!pcm) return invalidAudio();

    const waveform = await analyseWaveform(pcm, signal);
    if ((await original(db, id))?.content_hash !== row.content_hash) return unavailable();
    signal.throwIfAborted();
    save(row.content_hash, waveform);
    return Response.json(waveform);
  } catch {
    if (request.aborted) return new Response(null, { status: 499 });
    if (signal.aborted) return Response.json({ error: "Waveform analysis timed out" }, { status: 504 });
    return Response.json({ error: "Could not analyse this recording" }, { status: 500 });
  } finally {
    analysing = false;
  }
}
