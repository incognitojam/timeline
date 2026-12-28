import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAppStateDb } from "../db/app-state";
import { getAppStateDbPath, getTimelineDbPath } from "../db/paths";
import { type QueryExecutor, wrapDatabase } from "../db/pool";
import { getDb } from "../db/schema";
import { Database } from "../db/sqlite";
import { insertStoredAttachment } from "../media/attachments";
import { LocalMediaStore, setMediaStoreOverride } from "../media/storage";
import { setAudioToolsOverride } from "../platforms/call-recordings/transcribe/audio";
import { WAVEFORM_VERSION } from "../platforms/call-recordings/waveform";
import { recordingWaveformResponse } from "../platforms/call-recordings/waveform-api";
import type { CallWaveform } from "../shared/call-waveform";
import { seed } from "../testing/seed";
import { app } from "./index";

function decoder(ffmpegPath: string) {
  setAudioToolsOverride({ ffmpegPath, level: null, toWav: async () => {}, toFlac: async () => {} });
}

function savedRows() {
  return getAppStateDb().query<{ content_hash: string; version: number; waveform: string }, []>(
    "SELECT content_hash, version, waveform FROM recording_waveforms",
  ).all();
}

function forgetSaved() {
  getAppStateDb().run("DELETE FROM recording_waveforms");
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
  forgetSaved();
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
    expect(savedRows()).toEqual([]);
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
      forgetSaved();
      const decoded = await app.request(url);
      expect(decoded.status).toBe(200);
      expect(await decoded.json()).toMatchObject({ durationMs: 2000 });
    }

    // Everything from here fails, so nothing may be saved.
    forgetSaved();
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
    using timeout = spyOn(AbortSignal, "timeout");
    timeout.mockReturnValueOnce(AbortSignal.abort());
    expect((await app.request(url)).status).toBe(504);
    expect(savedRows()).toEqual([]);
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
    forgetSaved();
    seed(db, () => {
      db.run("DELETE FROM attachments WHERE event_id = ?", [id]);
      db.run("DELETE FROM events WHERE id = ?", [id]);
      db.run("DELETE FROM contacts WHERE id = ?", [contact]);
    });
    db.close();
  }
});

test("call waveforms are analysed once, then served from the saved result while the recording stays visible", async () => {
  const db = getDb();
  const appState = getAppStateDb();
  const dir = mkdtempSync(join(tmpdir(), "saved-waveform-"));
  const store = new LocalMediaStore(dir);
  const contact = db.run("INSERT INTO contacts(display_name) VALUES ('Saved Waveform Example')").lastInsertRowid;
  const add = async (name: string) => {
    const stored = await store.storeFile({ source: "call-recordings", relativePath: `${name}.amr`, content: Buffer.from(name) });
    const id = seed(db, () => {
      const id = Number(db.run(`INSERT INTO events (source, source_id, source_account, type, duration_ms, timestamp, people, raw_data)
        VALUES ('call-recordings', ?, 'test', 'recording:unknown', 2000, '2026-01-01T00:00:00Z', ?, '{}')`,
        [name, JSON.stringify([`contact:${contact}:recording`])]).lastInsertRowid);
      insertStoredAttachment(db, { eventId: id, source: "call-recordings", sourceId: name, mimeType: "audio/amr" }, stored);
      return id;
    });
    return { id, hash: stored.hash };
  };
  const first = await add("saved-waveform-first");
  const second = await add("saved-waveform-second");
  const fake = join(dir, "decoder");
  writeFileSync(`${fake}.pcm`, new Int16Array(16_000).fill(8192, 4000, 8000));
  writeFileSync(`${fake}.log`, "");
  writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\necho run >> "$0.log"\ncat "$0.pcm"\n', { mode: 0o755 });
  const decodes = () => readFileSync(`${fake}.log`, "utf8").split("\n").length - 1;
  const load = () => app.request(`/api/call-recordings/${first.id}/waveform`);
  // Reads in the caller's turn, so requests started together overlap.
  const reader = wrapDatabase(db);
  const start = (id: number) => recordingWaveformResponse(reader, id, new AbortController().signal);
  setMediaStoreOverride(store);
  decoder(fake);
  forgetSaved();
  using logged = spyOn(console, "error");
  logged.mockImplementation(() => {});
  try {
    // Leaving the page as the analysis finishes saves nothing.
    const leaving = new AbortController();
    let reads = 0;
    const leavesLate: QueryExecutor = {
      ...reader,
      get: (sql, ...params) => {
        if (++reads === 2) leaving.abort();
        return reader.get(sql, ...params);
      },
    };
    expect((await recordingWaveformResponse(leavesLate, first.id, leaving.signal)).status).toBe(499);
    expect(reads).toBe(2);
    expect(savedRows()).toEqual([]);
    writeFileSync(`${fake}.log`, "");

    // Two first views at once: one analyses, the other is told to retry.
    const [analysed, retry] = await Promise.all([start(first.id), start(first.id)]);
    expect(retry.status).toBe(503);
    expect(retry.headers.get("retry-after")).toBe("2");
    expect(analysed.status).toBe(200);
    const waveform: CallWaveform = await analysed.json();
    expect(waveform.peaks.some(p => p === 0.25)).toBeTrue();
    const expectWaveform = async () => {
      const response = await load();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual(waveform);
    };
    await expectWaveform();
    expect(decodes()).toBe(1);

    // On disk, so a restarted service finds it.
    using reopened = new Database(getAppStateDbPath(getTimelineDbPath()), { readonly: true });
    expect(reopened.query("SELECT content_hash, version FROM recording_waveforms").all())
      .toEqual([{ content_hash: first.hash, version: WAVEFORM_VERSION }]);

    // A saved result needs neither the decoder nor the local original, and doesn't wait for another analysis.
    setAudioToolsOverride(null);
    using path = spyOn(store, "getAbsolutePath");
    await expectWaveform();
    expect(path).not.toHaveBeenCalled();
    decoder(fake);
    const [other, saved, busy] = await Promise.all([start(second.id), start(first.id), start(second.id)]);
    expect(other.status).toBe(200);
    expect(saved.status).toBe(200);
    expect(busy.status).toBe(503);
    expect(decodes()).toBe(2);

    // Saved or not, only a visible recording with a stored original has a waveform.
    for (const [hide, show] of [
      [`UPDATE contacts SET hidden = 1 WHERE id = ${contact}`, `UPDATE contacts SET hidden = 0 WHERE id = ${contact}`],
      [`UPDATE events SET source_deleted_observed_at = timestamp WHERE id = ${first.id}`, `UPDATE events SET source_deleted_observed_at = NULL WHERE id = ${first.id}`],
      [`UPDATE attachments SET status = 'failed' WHERE event_id = ${first.id}`, `UPDATE attachments SET status = 'stored' WHERE event_id = ${first.id}`],
    ]) {
      db.run(hide);
      const response = await load();
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "No local recording available" });
      db.run(show);
      await expectWaveform();
    }
    expect(decodes()).toBe(2);

    // An event whose length no longer matches its audio is checked against the audio, not the saved result.
    db.run("UPDATE events SET duration_ms = 1000 WHERE id = ?", [first.id]);
    expect((await load()).status).toBe(415);
    db.run("UPDATE events SET duration_ms = 2000 WHERE id = ?", [first.id]);
    await expectWaveform();
    expect(decodes()).toBe(3);

    // Another analyser version is replaced, not kept beside the new one.
    appState.run("UPDATE recording_waveforms SET version = version - 1, waveform = '{}' WHERE content_hash = ?", [first.hash]);
    await expectWaveform();
    expect(decodes()).toBe(4);
    expect(savedRows().filter(row => row.content_hash === first.hash))
      .toEqual([{ content_hash: first.hash, version: WAVEFORM_VERSION, waveform: JSON.stringify(waveform) }]);
    expect(logged).not.toHaveBeenCalled();

    // A damaged value is analysed again and repaired.
    for (const damaged of [
      JSON.stringify(waveform).slice(0, -20),
      JSON.stringify({ ...waveform, peaks: [0.5] }),
      JSON.stringify({ ...waveform, markers: [{ kind: "keypad", startMs: 500, endMs: 300 }] }),
      JSON.stringify({ ...waveform, markers: [{ kind: "keypad", startMs: 1500, endMs: 2500 }] }),
    ]) {
      appState.run("UPDATE recording_waveforms SET waveform = ? WHERE content_hash = ?", [damaged, first.hash]);
      logged.mockClear();
      await expectWaveform();
      expect(logged).toHaveBeenCalledTimes(1);
      await expectWaveform();
      expect(logged).toHaveBeenCalledTimes(1);
    }
    expect(decodes()).toBe(8);

    // A failed save is logged and the response is still complete.
    forgetSaved();
    logged.mockClear();
    appState.run("CREATE TRIGGER refuse_waveform BEFORE INSERT ON recording_waveforms BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expectWaveform();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(savedRows()).toEqual([]);
  } finally {
    appState.run("DROP TRIGGER IF EXISTS refuse_waveform");
    forgetSaved();
    setAudioToolsOverride(undefined);
    setMediaStoreOverride(null);
    seed(db, () => {
      for (const { id } of [first, second]) {
        db.run("DELETE FROM attachments WHERE event_id = ?", [id]);
        db.run("DELETE FROM events WHERE id = ?", [id]);
      }
      db.run("DELETE FROM contacts WHERE id = ?", [contact]);
    });
    db.close();
  }
});
