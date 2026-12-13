import { passages } from "./shared/transcript";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapDatabase } from "../../db/pool";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { recordingAudioResponse } from "../call-recordings/audio";
import { decode, recordingStart } from "./decode";
import { importPixelRecording } from "./parser";
import { sample } from "./seed";

test("imports once, indexes the Google text and serves the original including byte ranges", async () => {
  const db = new Database(":memory:");
  try {
    initDb(db);
    const start = new Date(2026, 2, 12, 12, 15, 55);
    const { bytes, file } = sample(start);
    const path = join(tmpdir(), file);
    await Bun.write(path, bytes);
    expect((await importPixelRecording(db, path)).eventsAdded).toBe(1);
    expect((await importPixelRecording(db, path)).eventsAdded).toBe(0);
    const row = db
      .prepare(
        "SELECT id,timestamp,raw_data FROM events WHERE source='pixel-recorder' AND id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH 'rosemary')",
      )
      .get() as { id: number; timestamp: string; raw_data: string };
    expect(row.timestamp).toBe(start.toISOString());
    expect(passages(JSON.parse(row.raw_data).words)[1]).toEqual({ start: 6000, text: "Plant rosemary." });
    const response = await recordingAudioResponse(wrapDatabase(db), row.id, undefined);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    const range = await recordingAudioResponse(wrapDatabase(db), row.id, "bytes=10-19");
    expect(range.status).toBe(206);
    expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(10, 20));
  } finally {
    db.close();
  }
});

test("matches only one embedded candidate in the host zone across local midnight", () => {
  const created = Date.parse("2026-03-11T07:00:05Z");
  const start = (file: string) => recordingStart(file, created, 12000, "America/Los_Angeles");
  expect(start("Tuesday at 23_59.m4a")).toBe(created - 12000);
  expect(start("Copy of Tuesday at 23-59.m4a")).toBe(created - 12000);
  expect(start("Wednesday at 00_00.m4a")).toBe(created);
  expect(start("Copy of 10 Mar at 23-59.m4a")).toBe(created - 12000);
  for (const file of ["Wednesday at 23_59", "Tuesday at 23_58", "Tue at 23_59", "Copy of Copy of Tuesday at 23_59"]) {
    expect(() => start(file + ".m4a")).toThrow();
  }
  expect(() => recordingStart("Wednesday at 07_00.m4a", created, 3000, "UTC")).toThrow("unique start");
  // Both occurrences of 01:30 during the autumn clock change.
  expect(() =>
    recordingStart("Sunday at 01_30.m4a", Date.parse("2026-11-01T09:30:00Z"), 3600000, "America/Los_Angeles"),
  ).toThrow("unique start");
});

test("allows only a unique derived start up to two seconds after the named minute", () => {
  const midnight = Date.parse("2031-04-05T07:00:00Z");
  const file = "Copy of Friday at 23-59.m4a";
  const start = (offset: number, end = 600000, name = file) =>
    recordingStart(name, midnight + end, end - offset, "America/Los_Angeles");
  expect(start(0)).toBe(midnight);
  expect(start(1867)).toBe(midnight + 1867);
  expect(start(2000, 600000, "4 Apr at 23_59.m4a")).toBe(midnight + 2000);
  expect(() => start(2001)).toThrow("unique start");
  expect(() => start(-60001)).toThrow("unique start");
  expect(() => start(1867, 600000, "Saturday at 23_59.m4a")).toThrow("unique start");
  expect(() => start(1000, 2000)).toThrow("unique start");
  expect(() => start(-120000, 1000)).toThrow("unique start");
  expect(start(-1000, 1000)).toBe(midnight - 1000);
  expect(start(1000, 7 * 86400000 - 1000)).toBe(midnight + 7 * 86400000 - 1000);
});

test("rejects ambiguous, missing and corrupt metadata", () => {
  const t = Date.parse("2026-03-12T12:15:30Z");
  expect(() => recordingStart("12 Mar at 12_15.m4a", t, 12000, "UTC")).toThrow("unique start");
  expect(() => recordingStart("other.m4a", t, 12000, "UTC")).toThrow("expected a name");
  const { bytes } = sample(new Date(t));
  const corrupt = Buffer.from(bytes);
  corrupt.writeUInt32BE(1, corrupt.lastIndexOf("mdat") + 4);
  expect(() => decode(corrupt)).toThrow("transcript length");
  const noTranscript = Buffer.from(bytes);
  noTranscript.write("x", noTranscript.indexOf("application/transcription_2"));
  expect(() => decode(noTranscript)).toThrow("embedded Google transcript");
  expect(() => decode(bytes.subarray(0, -1))).toThrow();
  bytes.writeUInt32BE(0, bytes.indexOf("mvhd") + 8);
  expect(() => decode(bytes)).toThrow("creation time");
});
