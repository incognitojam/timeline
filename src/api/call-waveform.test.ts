import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapDatabase } from "../db/pool";
import { getDb } from "../db/schema";
import { insertStoredAttachment } from "../media/attachments";
import { LocalMediaStore, setMediaStoreOverride } from "../media/storage";
import { setAudioToolsOverride } from "../platforms/call-recordings/transcribe/audio";
import { recordingWaveformResponse } from "../platforms/call-recordings/waveform-api";
import type { CallWaveform } from "../shared/call-waveform";
import { seed } from "../testing/seed";
import { app } from "./index";

function decoder(ffmpegPath: string) {
  setAudioToolsOverride({ ffmpegPath, level: null, toWav: async () => {}, toFlac: async () => {} });
}

test("call waveforms analyse only visible local originals, without changing the recording or exposing decoder details", async () => {
  const db = getDb();
  const dir = mkdtempSync(join(tmpdir(), "call-waveform-"));
  const store = new LocalMediaStore(dir);
  // Two seconds of AMR-WB exercise resampling from 16 to 8 kHz.
  const frame = Buffer.alloc(18);
  frame[0] = 4;
  const bytes = Buffer.concat([Buffer.from("#!AMR-WB\n"), ...Array(100).fill(frame)]);
  const stored = await store.storeFile({ source: "call-recordings", relativePath: "sample.amr", content: bytes });
  const { contact, id } = seed(db, () => {
    const contact = db.run("INSERT INTO contacts(display_name) VALUES ('Waveform Example')").lastInsertRowid;
    const id = Number(db.run(`INSERT INTO events (source, source_id, source_account, type, duration_ms, timestamp, people, raw_data)
      VALUES ('call-recordings', 'waveform-test', 'test', 'recording:unknown', 2000, '2026-01-01T00:00:00Z', ?, '{}')`,
      [JSON.stringify([`contact:${contact}:recording`])]).lastInsertRowid);
    insertStoredAttachment(db, { eventId: id, source: "call-recordings", sourceId: "sample", mimeType: "audio/amr-wb" }, stored);
    return { contact, id };
  });
  const url = `/api/call-recordings/${id}/waveform`;
  setMediaStoreOverride(store);
  try {
    expect((await app.request(url.replace("/waveform", "x/waveform"))).status).toBe(404);
    setAudioToolsOverride(null);
    db.run("UPDATE events SET duration_ms = 7200000 WHERE id = ?", [id]);
    expect((await app.request(url)).status).toBe(503);
    db.run("UPDATE events SET duration_ms = 2000 WHERE id = ?", [id]);

    const fake = join(dir, "decoder");
    const pcm = new Int16Array(16_000);
    for (let i = 8000; i < 8800; i++) {
      pcm[i] = 8000 * (Math.sin(2 * Math.PI * 770 * i / 8000) + Math.sin(2 * Math.PI * 1336 * i / 8000));
    }
    writeFileSync(`${fake}.pcm`, pcm);
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\ncat "$0.pcm"\n', { mode: 0o755 });
    decoder(fake);
    // Start both in the same turn so the first is still reading when the
    // second tries to decode. Cancellation must leave the slot free.
    const abort = new AbortController();
    const pending = recordingWaveformResponse(wrapDatabase(db), id, abort.signal);
    const busy = await recordingWaveformResponse(wrapDatabase(db), id, new AbortController().signal);
    abort.abort();
    expect((await pending).status).toBe(499);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("2");
    const result = await app.request(url);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const body: CallWaveform = await result.json();
    expect(Object.keys(body).sort()).toEqual(["durationMs", "markers", "peaks"]);
    expect(body.durationMs).toBe(2000);
    expect(body.peaks.some(p => p > 0)).toBeTrue();
    expect(body.markers).toHaveLength(1);
    expect(body.markers[0]).toEqual({ kind: "keypad", startMs: expect.any(Number), endMs: expect.any(Number) });

    const ffmpeg = Bun.which("ffmpeg");
    if (ffmpeg) {
      decoder(ffmpeg);
      const decoded = await app.request(url);
      expect(decoded.status).toBe(200);
      expect(await decoded.json()).toMatchObject({ durationMs: 2000 });
    }

    decoder(fake);
    writeFileSync(`${fake}.pcm`, pcm.subarray(0, 8000));
    expect((await app.request(url)).status).toBe(415);
    writeFileSync(`${fake}.pcm`, pcm);
    db.run("UPDATE events SET duration_ms = 1000 WHERE id = ?", [id]);
    expect((await app.request(url)).status).toBe(415);
    db.run("UPDATE events SET duration_ms = 7200020 WHERE id = ?", [id]);
    expect((await app.request(url)).status).toBe(413);
    db.run("UPDATE events SET duration_ms = 2000, source_deleted_observed_at = timestamp WHERE id = ?", [id]);
    expect((await app.request(url)).status).toBe(404);
    db.run("UPDATE events SET source_deleted_observed_at = NULL WHERE id = ?", [id]);

    db.run("UPDATE events SET source = 'pixel-recorder' WHERE id = ?", [id]);
    expect((await app.request(url)).status).toBe(404);
    db.run("UPDATE events SET source = 'call-recordings' WHERE id = ?", [id]);

    const absolute = store.getAbsolutePath(stored.storagePath);
    using path = spyOn(store, "getAbsolutePath");
    path.mockImplementationOnce(() => {
      db.run("UPDATE contacts SET hidden = 1 WHERE id = ?", [contact]);
      return absolute;
    });
    expect((await app.request(url)).status).toBe(404);
    expect((await app.request(url)).status).toBe(404);
    expect(path).toHaveBeenCalledTimes(1);
    db.run("UPDATE contacts SET hidden = 0 WHERE id = ?", [contact]);
    using restore = spyOn(store, "restoreFromRemote");
    using uncached = spyOn(store, "readUncached");
    path.mockReturnValueOnce(join(dir, "evicted.amr"));
    expect((await app.request(url)).status).toBe(404);
    expect(restore).not.toHaveBeenCalled();
    expect(uncached).not.toHaveBeenCalled();
    path.mockReturnValueOnce(`${fake}.pcm`);
    expect((await app.request(url)).status).toBe(415);
    path.mockReturnValueOnce(fake);
    expect((await app.request(url)).status).toBe(404);
    path.mockImplementationOnce(() => { throw new Error("private path"); });
    const error = await app.request(url);
    expect(error.status).toBe(500);
    expect(await error.text()).not.toContain("private path");
    expect(await Bun.file(absolute).bytes()).toEqual(new Uint8Array(bytes));

    if (ffmpeg) {
      // Six 20 ms frames of synthetic 770 + 1336 Hz audio, encoded once
      // with OpenCORE AMR-NB at 4.75 kbit/s. No encoder needed at runtime.
      const content = Buffer.from(
        "IyFBTVIKBCDoLK/lZfKPQS2KRgQYkiKt4afPF8REQYgEGPMirOHhr1aNiCxwBBjzIqzRcX6LXYasyAQY8yJu4fY/21MGGy4EGJIlnPvEcoWzMAy4",
        "base64",
      );
      const tone = await store.storeFile({ source: "call-recordings", relativePath: "tone.amr", content });
      db.run("UPDATE events SET duration_ms = 120 WHERE id = ?", [id]);
      insertStoredAttachment(db, { eventId: id, source: "call-recordings", sourceId: "sample", mimeType: "audio/amr" }, tone);
      decoder(ffmpeg);
      const decoded = await app.request(url);
      expect(decoded.status).toBe(200);
      expect(await decoded.json()).toMatchObject({ durationMs: 120, markers: [{ kind: "keypad" }] });
    }
  } finally {
    setAudioToolsOverride(undefined);
    setMediaStoreOverride(null);
    seed(db, () => {
      db.run("DELETE FROM attachments WHERE event_id = ?", [id]);
      db.run("DELETE FROM events WHERE id = ?", [id]);
      db.run("DELETE FROM contacts WHERE id = ?", [contact]);
    });
    db.close();
  }
});
