import { sample } from "../../pixel-recorder/seed";
import { importPixelRecording } from "../../pixel-recorder/parser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { app } from "../../../api/index";
import { setServiceComponents } from "../../../api/status";
import { getAppStateDb } from "../../../db/app-state";
import { enqueueJob } from "../../../jobs/store";
import { getDb } from "../../../db/schema";
import { eventsForDayContext } from "../../../summary/day-summary";
import type { TimelineEvent } from "../../../db/schema";
import { importRecordingFile } from "../parser";
import { type AudioTools, FFMPEG_MISSING, ffmpegLeveller, LEVELLING_FILTER, setAudioToolsOverride, wavPeak } from "./audio";
import { runTranscribeJob } from "./job";
import { carriedNames, compareTranscripts } from "./compare";
import { labelledWords, renderContent, renderTurns } from "./render";
import { scribeSettings } from "./scribe";
import { comparisonWords, currentRun, discardUnsentRun, finishRun, latestRunId, readRecordingEvent, RunChanged, runTurns, SILENT_ERROR, startRun } from "./store";

const KEY = "planted-scribe-key-5e2a91";
const OWNER = "Alex Rivera";
const CALLER = "Jordan Example";
const NUMBER = "+447700900461";
const JSON_HEADERS = { "Content-Type": "application/json" };
const db = getDb();
let dir: string;
let file = 0;

/** A 16 kHz mono 16-bit WAV whose samples all have `amplitude`, alternating sign. */
function wav(seconds: number, amplitude: number): Uint8Array {
  const samples = seconds * 16_000;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => bytes.set(new TextEncoder().encode(value), at);
  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, i % 2 === 0 ? amplitude : -amplitude, true);
  return bytes;
}

/** Stands in for afconvert: "decodes" to a WAV of the given amplitude. Without ffmpeg unless `level` is given. */
function tools(amplitude: number, level: AudioTools["level"] = null): AudioTools {
  return {
    toWav: async (_input, output) => writeFileSync(output, wav(2, amplitude)),
    toFlac: async (input, output) => writeFileSync(output, readFileSync(input)),
    level,
  };
}

function amrNb(seconds: number): Uint8Array {
  const frames = seconds * 50;
  const bytes = new Uint8Array(6 + frames * 32).fill(file);
  bytes.set(new TextEncoder().encode("#!AMR\n"), 0);
  for (let i = 0; i < frames; i++) bytes[6 + i * 32] = 0x3c;
  return bytes;
}

/** Imports a synthetic recording with a Cube contact suffix and returns its event id. */
async function recording(seconds = 90, contact = "07700900461"): Promise<number> {
  file++;
  const minutes = 10 * 60 + file;
  const at = `${String(Math.floor(minutes / 60)).padStart(2, "0")}${String(minutes % 60).padStart(2, "0")}00`;
  const path = join(dir, `phone_20261201-${at}_${contact}.amr`);
  writeFileSync(path, amrNb(seconds));
  const outcome = await importRecordingFile(db, path, {
    sourceAccount: "owner",
    importBatch: "transcribe-test",
    timeZone: "Europe/London",
    convert: async () => ({ bytes: new TextEncoder().encode(`playable-${file}`), extension: ".m4a", mimeType: "audio/mp4" }),
  });
  if (outcome.status !== "imported") throw new Error(`not imported: ${outcome.status}`);
  return outcome.eventId;
}

const SCRIBE_RESPONSE = {
  language_code: "en",
  text: "Hello, this is Alex. Hi Alex, Jordan here.",
  words: [
    { text: "Hello,", start: 0.4, end: 0.8, type: "word", speaker_id: "speaker_0", logprob: -0.1 },
    { text: " ", start: 0.8, end: 0.9, type: "spacing", speaker_id: "speaker_0" },
    { text: "this", start: 0.9, end: 1.1, type: "word", speaker_id: "speaker_0" },
    { text: " ", start: 1.1, end: 1.2, type: "spacing", speaker_id: "speaker_0" },
    { text: "is", start: 1.2, end: 1.3, type: "word", speaker_id: "speaker_0" },
    { text: " ", start: 1.3, end: 1.4, type: "spacing", speaker_id: "speaker_0" },
    { text: "Alex.", start: 1.4, end: 1.8, type: "word", speaker_id: "speaker_0" },
    { text: " ", start: 1.8, end: 75, type: "spacing", speaker_id: "speaker_0" },
    { text: "(laughs)", start: 75, end: 75.5, type: "audio_event", speaker_id: "speaker_1" },
    { text: "Hi", start: 75.5, end: 75.8, type: "word", speaker_id: "speaker_1" },
    { text: " ", start: 75.8, end: 75.9, type: "spacing", speaker_id: "speaker_1" },
    { text: "Alex, quokka-marker here.", start: 75.9, end: 77, type: "word", speaker_id: "speaker_1" },
  ],
};

/** A synthetic Scribe response: each segment is a speaker saying that many invented words. */
function scribeSegments(segments: [speaker: string, words: number][]) {
  const words: unknown[] = [];
  let at = 0;
  for (const [speaker, count] of segments) {
    for (let i = 0; i < count; i++) {
      words.push({ text: `${speaker.replace("speaker_", "w")}x${i}`, start: at, end: at + 0.3, type: "word", speaker_id: speaker });
      words.push({ text: " ", start: at + 0.3, end: at + 0.4, type: "spacing", speaker_id: speaker });
      at += 0.4;
    }
  }
  return { language_code: "en", text: "", words };
}

interface SentRequest {
  url: string;
  key: string | null;
  fields: Record<string, string[]>;
  fileName: string | null;
}

/** A fake ElevenLabs for the job: answers the balance, records what Scribe was sent and answers with `respond`. */
function fakeScribe(respond: (request: SentRequest) => Response | Promise<Response>, remaining = 50_000) {
  const sent: SentRequest[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/v1/user/subscription")) return Response.json({ character_count: 100_000 - remaining, character_limit: 100_000 });
    const fields: Record<string, string[]> = {};
    let fileName: string | null = null;
    for (const [name, value] of (init?.body as FormData).entries() as Iterable<[string, string | File]>) {
      if (typeof value === "string") (fields[name] ??= []).push(value);
      else fileName = value.name;
    }
    const request = { url, key: new Headers(init?.headers).get("xi-api-key"), fields, fileName };
    sent.push(request);
    return respond(request);
  };
  return { sent, fetch };
}

/** Answers the balance route of the API's own fetch. */
function fakeBalance(remaining: number) {
  return spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({ character_count: 100_000 - remaining, character_limit: 100_000 })) as unknown as typeof fetch);
}

async function getTranscript(eventId: number) {
  return (await app.request(`/api/call-recordings/${eventId}/transcript`)).json();
}

function submitTerms(eventId: number, suffix: "" | "/estimate", body: unknown) {
  return app.request(`/api/call-recordings/${eventId}/transcribe${suffix}`, {
    method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body),
  });
}

async function requestWithTerms(eventId: number, terms: string[]): Promise<number> {
  const estimate = await (await submitTerms(eventId, "/estimate", terms)).json();
  expect((await submitTerms(eventId, "", estimate)).status).toBe(202);
  return latestRunId(db, eventId)!;
}

function patchSpeakers(eventId: number, body: object) {
  return app.request(`/api/call-recordings/${eventId}/transcript`, {
    method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify(body),
  });
}

async function postTranscribe(eventId: number, quote: unknown, acceptPossibleCharge = false, preparation?: unknown, engine?: unknown, speakerLimit?: unknown) {
  return app.request(`/api/call-recordings/${eventId}/transcribe`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ quote, keyterms: (await getTranscript(eventId)).estimate.keyterms, acceptPossibleCharge, preparation, engine, speakerLimit }),
  });
}

async function quoteFor(eventId: number): Promise<string> {
  return (await getTranscript(eventId)).estimate.quote;
}

function jobsFor(eventId: number) {
  return getAppStateDb().prepare("SELECT * FROM jobs WHERE kind = 'transcribe' AND dedupe_key = ?").all(`transcribe:${eventId}`) as {
    id: number;
    status: string;
    payload: string;
    max_attempts: number;
    error: string | null;
  }[];
}

function runs(eventId: number) {
  return db.prepare("SELECT * FROM call_transcripts WHERE event_id = ? ORDER BY id").all(eventId) as {
    id: number;
    status: string;
    sent_at: string | null;
    error: string | null;
    response: string | null;
    speaker_names: string | null;
    is_current: number;
    settings: string;
    preparation: string;
  }[];
}

function content(eventId: number): string | null {
  return (db.prepare("SELECT content FROM events WHERE id = ?").get(eventId) as { content: string | null }).content;
}

/** Asks for a transcription at the shown estimate and returns the queued job's run id. */
async function requestRun(eventId: number, acceptPossibleCharge = false, preparation?: "original" | "levelled", speakerLimit?: number | null): Promise<number> {
  const res = await postTranscribe(eventId, await quoteFor(eventId), acceptPossibleCharge, preparation, undefined, speakerLimit);
  expect(res.status).toBe(202);
  const job = jobsFor(eventId).find((row) => row.status === "queued");
  if (!job) throw new Error("no queued job");
  getAppStateDb().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(job.id);
  return (JSON.parse(job.payload) as { runId: number }).runId;
}

function finishJobs(eventId: number, status = "succeeded") {
  getAppStateDb().prepare("UPDATE jobs SET status = ? WHERE dedupe_key = ? AND status IN ('queued', 'running')").run(status, `transcribe:${eventId}`);
}

const logs: ReturnType<typeof spyOn>[] = [];
let balanceSpy: ReturnType<typeof fakeBalance> | null = null;
const previousKey = process.env.ELEVENLABS_API_KEY;

beforeAll(() => {
  setServiceComponents({ schedulerEnabled: true });
  const owner = db.prepare("INSERT INTO contacts (display_name, is_self) VALUES (?, 1) RETURNING id").get(OWNER) as { id: number };
  const caller = db.prepare("INSERT INTO contacts (display_name) VALUES (?) RETURNING id").get(CALLER) as { id: number };
  db.prepare("INSERT OR IGNORE INTO identities (platform, platform_id, display_name) VALUES ('phone', ?, NULL)").run(NUMBER);
  db.prepare("UPDATE identities SET contact_id = ? WHERE platform = 'phone' AND platform_id = ?").run(caller.id, NUMBER);
  db.prepare("INSERT OR IGNORE INTO identities (platform, platform_id, contact_id) VALUES ('phone', 'owner-test', ?)").run(owner.id);
});

afterAll(() => {
  setServiceComponents({ schedulerEnabled: false });
  db.prepare("DELETE FROM contacts WHERE display_name IN (?, ?)").run(OWNER, CALLER);
  if (previousKey === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = previousKey;
});

beforeEach(() => {
  dir = join(tmpdir(), `transcribe-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  process.env.ELEVENLABS_API_KEY = KEY;
  // Credits held back for runs sent recently belong to earlier tests.
  db.prepare("UPDATE call_transcripts SET sent_at = '2000-01-01T00:00:00.000Z' WHERE sent_at IS NOT NULL").run();
  setAudioToolsOverride(tools(9_000));
  balanceSpy = fakeBalance(50_000);
  logs.push(spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn"));
});

afterEach(() => {
  // Neither the key nor what the fake Scribe sends back as an error may reach a log line.
  for (const log of logs.splice(0)) {
    const text = JSON.stringify(log.mock.calls);
    log.mockRestore();
    for (const secret of [KEY, CALLER, OWNER, NUMBER, "07700900461", "quokka-marker"]) expect(text).not.toContain(secret);
  }
  balanceSpy?.mockRestore();
  setAudioToolsOverride(undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("rendering", () => {
  test("turns follow speaker changes, skip sound tags, and carry the wall-clock time", () => {
    const turns = renderTurns(SCRIBE_RESPONSE, "2026-12-01T10:00:00.000Z", "Europe/London");
    expect(turns).toEqual([
      { speakerId: "speaker_0", speaker: "Speaker 1", label: "Speaker 1", start: 0.4, time: "10:00", text: "Hello, this is Alex." },
      { speakerId: "speaker_1", speaker: "Speaker 2", label: "Speaker 2", start: 75.5, time: "10:01", text: "Hi Alex, quokka-marker here." },
    ]);
    expect(renderContent(turns)).toBe("10:00 Speaker 1: Hello, this is Alex.\n10:01 Speaker 2: Hi Alex, quokka-marker here.");
  });

  test("names replace the labels of the speakers they name, and nothing else", () => {
    const named = renderTurns(SCRIBE_RESPONSE, "2026-12-01T10:00:00.000Z", "Europe/London", { speaker_1: "Sam Example" });
    expect(renderContent(named)).toBe("10:00 Speaker 1: Hello, this is Alex.\n10:01 Sam Example: Hi Alex, quokka-marker here.");
    // Two speakers given one name stay two turns.
    const same = renderTurns(SCRIBE_RESPONSE, "2026-12-01T10:00:00.000Z", "Europe/London", { speaker_0: "Sam", speaker_1: "Sam" });
    expect(same.map((turn) => [turn.speakerId, turn.speaker])).toEqual([["speaker_0", "Sam"], ["speaker_1", "Sam"]]);
  });

  describe("stray speakers", () => {
    const shape = (response: unknown, names = {}) =>
      renderTurns(response, "2026-12-01T10:00:00.000Z", "Europe/London", names).map((turn) => [turn.speaker, turn.text.split(" ").length]);

    test("a few words split off a long one-to-one call go to the speaker around them", () => {
      // Three words in 1,200 (0.25%).
      expect(shape(scribeSegments([["speaker_0", 400], ["speaker_1", 200], ["speaker_2", 3], ["speaker_1", 197], ["speaker_0", 400]]))).toEqual([
        ["Speaker 1", 400],
        ["Speaker 2", 400],
        ["Speaker 1", 400],
      ]);
      // Eight words in 500 (1.6%), between two different speakers: they stay with the one before.
      expect(shape(scribeSegments([["speaker_0", 300], ["speaker_2", 8], ["speaker_1", 40], ["speaker_0", 152]]))).toEqual([
        ["Speaker 1", 308],
        ["Speaker 2", 40],
        ["Speaker 1", 152],
      ]);
    });

    test("a stray at the very start goes to the speaker after it, and the others are numbered without it", () => {
      expect(shape(scribeSegments([["speaker_2", 2], ["speaker_0", 300], ["speaker_1", 200]]))).toEqual([
        ["Speaker 1", 302],
        ["Speaker 2", 200],
      ]);
      expect(shape(scribeSegments([["speaker_0", 300], ["speaker_1", 200], ["speaker_2", 2]]))).toEqual([
        ["Speaker 1", 300],
        ["Speaker 2", 202],
      ]);
    });

    test("the second speaker of a lopsided call, a lone speaker and a real third person stay", () => {
      expect(shape(scribeSegments([["speaker_0", 80], ["speaker_1", 1]]))).toEqual([["Speaker 1", 80], ["Speaker 2", 1]]);
      expect(shape(scribeSegments([["speaker_0", 60]]))).toEqual([["Speaker 1", 60]]);
      // A stray that says more than a lopsided call's real second speaker: nothing can tell them apart, so neither folds.
      expect(shape(scribeSegments([["speaker_0", 300], ["speaker_2", 6], ["speaker_0", 300], ["speaker_1", 4]])).map(([speaker]) => speaker)).toEqual(["Speaker 1", "Speaker 2", "Speaker 1", "Speaker 3"]);
      // A third person on a conference call.
      expect(shape(scribeSegments([["speaker_0", 300], ["speaker_1", 200], ["speaker_2", 60]])).map(([speaker]) => speaker)).toEqual(["Speaker 1", "Speaker 2", "Speaker 3"]);
      // Few words, but a large share of a short call.
      expect(shape(scribeSegments([["speaker_0", 50], ["speaker_1", 40], ["speaker_2", 5]])).map(([speaker]) => speaker)).toEqual(["Speaker 1", "Speaker 2", "Speaker 3"]);
      // A small share, but more than a few words.
      expect(shape(scribeSegments([["speaker_0", 1000], ["speaker_1", 900], ["speaker_2", 12]])).map(([speaker]) => speaker)).toEqual(["Speaker 1", "Speaker 2", "Speaker 3"]);
    });

    test("words with no speaker count toward the call, and a stray after them stays in their turn", () => {
      const response = scribeSegments([["speaker_0", 40], ["speaker_1", 40], ["speaker_none", 18], ["speaker_2", 2]]);
      for (const word of response.words as { speaker_id: string | null }[]) if (word.speaker_id === "speaker_none") word.speaker_id = null;
      // Two words in 100 is 2%, so they fold, into the unknown speaker before them.
      expect(shape(response)).toEqual([["Speaker 1", 40], ["Speaker 2", 40], ["Unknown speaker", 20]]);
    });

    test("a speaker the owner named is not folded, and unfolded rendering is kept for older text", () => {
      const response = scribeSegments([["speaker_0", 400], ["speaker_2", 3], ["speaker_1", 400]]);
      expect(shape(response, { speaker_2: "Sam Example" })).toEqual([["Speaker 1", 400], ["Sam Example", 3], ["Speaker 3", 400]]);
      expect(renderTurns(response, "2026-12-01T10:00:00.000Z", "Europe/London", {}, false).map((turn) => turn.speaker)).toEqual(["Speaker 1", "Speaker 2", "Speaker 3"]);
    });
  });

  test("day contexts keep a recording but not its transcript", () => {
    const events = [
      { source: "call-recordings", content: "10:00 Speaker 1: quokka-marker", title: "Call" },
      { source: "phone", content: "2m 0s", title: "Call" },
      { source: "recall", content: "screen", title: "Capture" },
      { source: "spotify-friends", content: "track", title: "Legacy" },
      { source: "steam-friends", content: "game", title: "Legacy" },
      { source: "google-location-sharing", content: "location", title: "Legacy" },
    ] as unknown as TimelineEvent[];
    expect(eventsForDayContext(events).map((event) => [event.source, event.content])).toEqual([
      ["call-recordings", null],
      ["phone", "2m 0s"],
    ]);
  });
});

describe("asking for a transcription", () => {
  test("the estimate uses the key-term rate, and shows the proposed names", async () => {
    const eventId = await recording(90);
    const res = await app.request(`/api/call-recordings/${eventId}/transcript`);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      timeZone: "Europe/London",
      unavailable: null,
      levellingUnavailable: FFMPEG_MISSING,
      engines: ["elevenlabs/scribe_v3", "elevenlabs/scribe_v2"],
      estimate: { credits: 35, keyterms: [OWNER, CALLER], quote: expect.any(String) },
      possiblyCharged: false,
      run: null,
      newVersion: null,
      previous: null,
      parties: null,
    });
    expect(text).not.toContain(KEY);
  });

  test("an older tab omitting the terms must refresh before it can send names", async () => {
    const id = await recording();
    const res = await app.request(`/api/call-recordings/${id}/transcribe`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ quote: await quoteFor(id) }),
    });
    expect(res.status).toBe(409);
    expect(jobsFor(id)).toEqual([]);
  });

  for (const terms of [[], ["Project Finch", "Calendula"]]) {
    test(`only confirmed terms reach the worker (${terms.length})`, async () => {
      const id = await recording(90);
      expect((await submitTerms(id, "/estimate", ["a", "a"])).status).toBe(400);
      const { quote, credits } = await (await submitTerms(id, "/estimate", terms)).json();
      expect(credits).toBe(terms.length ? 35 : 29);
      expect((await submitTerms(id, "", { quote, keyterms: ["Other"] })).status).toBe(409);
      expect((await submitTerms(id, "", { quote, keyterms: terms })).status).toBe(202);
      const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
      await runTranscribeJob(db, runs(id)[0]!.id, new AbortController().signal, { fetch: scribe.fetch });
      if (terms.length) expect(scribe.sent[0]?.fields.keyterms).toEqual(terms);
      else expect(scribe.sent[0]?.fields.keyterms).toBeUndefined();
      finishJobs(id);
      const result = await app.request(`/api/call-recordings/${id}/transcript`);
      expect(result.headers.get("Cache-Control")).toBe("private, no-store");
      const { estimate } = await result.json();
      expect(estimate).toMatchObject({ credits, keyterms: terms });
      db.run("UPDATE contacts SET hidden = 1 WHERE display_name = ?", [CALLER]);
      try {
        expect((await getTranscript(id)).estimate.keyterms).toEqual([]);
        expect((await submitTerms(id, "", estimate)).status).toBe(409);
      } finally {
        db.run("UPDATE contacts SET hidden = 0 WHERE display_name = ?", [CALLER]);
      }
    });
  }

  test("a changed quote, a short balance, a short recording, a missing converter or job runner are refused before anything is queued", async () => {
    const eventId = await recording(90);
    expect((await postTranscribe(eventId, 35)).status).toBe(409);
    expect(await (await postTranscribe(eventId, "not-the-quote")).json()).toMatchObject({
      error: "What would be sent or charged has changed; check it and confirm again",
    });

    balanceSpy?.mockRestore();
    balanceSpy = fakeBalance(20);
    const short = await postTranscribe(eventId, await quoteFor(eventId));
    expect(short.status).toBe(409);
    expect((await short.json()).error).toBe("This needs about 35 credits and the plan has 20 left");

    const brief = await recording(6);
    expect((await getTranscript(brief)).unavailable).toBe("Too short to transcribe");
    expect((await postTranscribe(brief, await quoteFor(brief))).status).toBe(409);

    setServiceComponents({ schedulerEnabled: false });
    expect((await getTranscript(eventId)).unavailable).toContain("needs the service's job runner");
    setServiceComponents({ schedulerEnabled: true });
    setAudioToolsOverride(null);
    expect((await getTranscript(eventId)).unavailable).toBe("Transcription needs the macOS service");

    expect(jobsFor(eventId)).toEqual([]);
    expect(jobsFor(brief)).toEqual([]);
    expect(runs(eventId)).toEqual([]);
  });

  test("two presses at once make one run and one single-attempt job", async () => {
    const eventId = await recording(90);
    const quote = await quoteFor(eventId);
    const responses = await Promise.all([postTranscribe(eventId, quote), postTranscribe(eventId, quote), postTranscribe(eventId, quote)]);
    expect(responses.map((res) => res.status).sort()).toEqual([202, 409, 409]);
    expect(runs(eventId)).toHaveLength(1);
    const jobs = jobsFor(eventId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.max_attempts).toBe(1);
    expect(JSON.parse(jobs[0]?.payload ?? "{}")).toEqual({ runId: runs(eventId)[0]?.id });
    expect((await getTranscript(eventId)).run.status).toBe("sending");
    finishJobs(eventId, "cancelled");
  });

  test("a press whose balance check outlasts another attempt is refused, so it cannot start a second paid run", async () => {
    const eventId = await recording(90);
    const quote = await quoteFor(eventId);
    // Hold this press's balance answer until another attempt has started and been interrupted.
    balanceSpy?.mockRestore();
    const held = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    let calls = 0;
    balanceSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      if (++calls === 1) {
        waiting.resolve();
        await held.promise;
      }
      return Response.json({ character_count: 0, character_limit: 100_000 });
    }) as unknown as typeof fetch);
    const late = postTranscribe(eventId, quote);
    await waiting.promise;
    const first = await postTranscribe(eventId, quote);
    expect(first.status).toBe(202);
    const run = runs(eventId)[0];
    if (!run) throw new Error("no run");
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ? WHERE id = ?").run(new Date().toISOString(), run.id);
    finishJobs(eventId, "failed");
    held.resolve();
    const res = await late;
    expect(res.status).toBe(409);
    expect(runs(eventId)).toHaveLength(1);
    expect(jobsFor(eventId)).toHaveLength(1);
  });

  test("two recordings cannot both be accepted against the same credits", async () => {
    const first = await recording(90);
    const second = await recording(90);
    balanceSpy?.mockRestore();
    balanceSpy = fakeBalance(60);
    expect((await postTranscribe(first, await quoteFor(first))).status).toBe(202);
    const refused = await postTranscribe(second, await quoteFor(second));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("This needs about 35 credits and the plan has 25 left");
    finishJobs(first, "cancelled");
  });

  test("a request that would join an earlier run's queued job is refused and leaves no run", async () => {
    const eventId = await recording(90);
    enqueueJob({ kind: "transcribe", source: "call-recordings", payload: { runId: -1 }, dedupeKey: `transcribe:${eventId}`, maxAttempts: 1 });
    const res = await postTranscribe(eventId, await quoteFor(eventId));
    expect(res.status).toBe(409);
    expect(runs(eventId)).toEqual([]);
    finishJobs(eventId, "cancelled");
  });

  test("names that became known after the quote are not sent on it", async () => {
    const eventId = await recording(90);
    db.prepare("UPDATE contacts SET is_self = 0 WHERE display_name = ?").run(OWNER);
    db.prepare("UPDATE identities SET contact_id = NULL WHERE platform = 'phone' AND platform_id = ?").run(NUMBER);
    try {
      const audioOnly = await getTranscript(eventId);
      expect(audioOnly.estimate.keyterms).toEqual([]);
      db.prepare("UPDATE contacts SET is_self = 1 WHERE display_name = ?").run(OWNER);
      const res = await postTranscribe(eventId, audioOnly.estimate.quote);
      expect(res.status).toBe(409);
      expect(runs(eventId)).toEqual([]);
    } finally {
      db.prepare("UPDATE contacts SET is_self = 1 WHERE display_name = ?").run(OWNER);
      const caller = db.prepare("SELECT id FROM contacts WHERE display_name = ?").get(CALLER) as { id: number };
      db.prepare("UPDATE identities SET contact_id = ? WHERE platform = 'phone' AND platform_id = ?").run(caller.id, NUMBER);
    }
  });
});

describe("the transcribe job", () => {
  test("plays and transcribes a name-only phone recording without identifying the caller", async () => {
    const eventId = await recording(90, "Alice");
    const audio = await app.request(`/api/call-recordings/${eventId}/audio`, { headers: { Range: "bytes=0-7" } });
    expect(audio.status).toBe(206);
    expect(await audio.text()).toBe("playable");
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(eventId);
    expect(content(eventId)).toContain("quokka-marker");
    expect((await getTranscript(eventId)).parties.others).toEqual([]);
    expect(scribe.sent[0]?.fields.keyterms ?? []).not.toContain("Alice");
  });

  test("rejects invalid speaker limits before queueing a paid run", async () => {
    const eventId = await recording(90);
    const quote = await quoteFor(eventId);
    for (const invalid of [0, -1, 2.5, 33, "3", true, {}]) {
      expect((await postTranscribe(eventId, quote, false, undefined, undefined, invalid)).status).toBe(400);
    }
    expect(jobsFor(eventId)).toHaveLength(0);
  });

  test("sends the audio with the names as key terms, then writes the transcript where search and MCP read it", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(eventId);

    expect(scribe.sent).toHaveLength(1);
    expect(scribe.sent[0]).toMatchObject({ url: "https://api.elevenlabs.io/v1/speech-to-text", key: KEY, fileName: "audio.flac" });
    expect(scribe.sent[0]?.fields.num_speakers).toBeUndefined();
    expect(scribe.sent[0]?.fields).toMatchObject({
      model_id: ["scribe_v3"],
      language_code: ["en"],
      diarize: ["true"],
      keyterms: [OWNER, CALLER],
    });
    expect(content(eventId)).toMatch(/^10:(\d\d) Speaker 1: Hello, this is Alex\.\n10:\d\d Speaker 2: Hi Alex, quokka-marker here\.$/);
    const found = db.prepare("SELECT rowid FROM events_fts WHERE events_fts MATCH 'quokka'").all() as { rowid: number }[];
    expect(found.map((row) => row.rowid)).toContain(eventId);

    const transcript = await getTranscript(eventId);
    expect(transcript.run).toMatchObject({ status: "done", engine: "elevenlabs/scribe_v3", canRetry: false, olderInputs: null });
    expect(transcript.run.turns).toHaveLength(2);
    // Names are offered for speaker labels and the next estimate only.
    expect(transcript.parties).toEqual({ self: OWNER, others: [CALLER], allOthers: true });
    expect(JSON.stringify({ ...transcript, estimate: null, parties: null })).not.toContain(OWNER);
  });

  test("wavPeak reads afconvert extensible PCM and rejects malformed or unsupported formats", async () => {
    // Mono 48 kHz AAC decoded by afconvert with -f WAVE -d LEI16 -c 1.
    const fmt = Buffer.from("feff010080bb0000007701000200100016001000040000000100000000001000800000aa00389b71", "hex");
    const bytes = Buffer.from(wav(1, 0));
    const decoded = Buffer.concat([bytes.subarray(0, 20), fmt, bytes.subarray(36)]);
    decoded.writeUInt32LE(decoded.length - 8, 4);
    decoded.writeUInt32LE(fmt.length, 16);
    const path = join(dir, "decoded.wav");
    writeFileSync(path, decoded);
    expect(await wavPeak(path)).toBe(0);
    decoded.writeInt16LE(-1200, 68);
    writeFileSync(path, decoded);
    expect(await wavPeak(path)).toBe(1200);

    for (const [offset, value] of [
      [44, 3], // IEEE float
      [59, 0], // unknown GUID with the same first word as PCM
      [38, 12], // valid bits
      [36, 21], // extension too short for the GUID
      [36, 23], // extension exceeds the fmt chunk
      [34, 24], // container bits
    ] as const) {
      const invalid = Buffer.from(decoded);
      invalid[offset] = value;
      writeFileSync(path, invalid);
      await expect(wavPeak(path)).rejects.toThrow("The decoded audio is not 16-bit PCM");
    }
  });

  test("a silent recording is refused without sending anything", async () => {
    setAudioToolsOverride(tools(2));
    const eventId = await recording(60);
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(scribe.sent).toEqual([]);
    expect(runs(eventId)[0]).toMatchObject({ status: "failed", error: SILENT_ERROR, sent_at: null });
    expect((await getTranscript(eventId)).run).toMatchObject({ status: "failed", canRetry: false });
    expect(content(eventId)).toBeNull();
  });

  test("a key without Speech to Text access says so, and can be tried again", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() =>
      Response.json({ detail: { status: "missing_permissions", message: "The API key you used is missing the permission speech_to_text to execute this operation." } }, { status: 401 }));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(runs(eventId)[0]?.error).toBe("The ElevenLabs key does not have Speech to Text access (HTTP 401, missing_permissions); nothing was transcribed");
    expect((await getTranscript(eventId)).run.canRetry).toBe(true);
  });

  test("a refused request fails with fixed text and can be tried again", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() =>
      Response.json({ detail: { status: "invalid_api_key", message: `Key ${KEY} rejected for ${CALLER} ${NUMBER}` } }, { status: 401 }));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    const [run] = runs(eventId);
    expect(run?.error).toBe("ElevenLabs refused the API key (HTTP 401, invalid_api_key); nothing was transcribed");
    const stored = JSON.stringify({ run: { ...run, settings: null }, jobs: jobsFor(eventId), transcript: { ...await getTranscript(eventId), estimate: null } });
    for (const secret of [KEY, CALLER, NUMBER]) expect(stored).not.toContain(secret);
    expect((await getTranscript(eventId)).run.canRetry).toBe(true);
    await requestRun(eventId);
    expect(runs(eventId).map((row) => [row.status, row.is_current])).toEqual([["failed", 0], ["sending", 1]]);
    finishJobs(eventId, "cancelled");
  });

  test("a request that may have been charged needs a second confirmation", async () => {
    const eventId = await recording(90);
    const runId = await requestWithTerms(eventId, ["Juniper"]);
    const scribe = fakeScribe(() => new Response("upstream gone", { status: 503 }));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "interrupted" });
    finishJobs(eventId);
    expect(await getTranscript(eventId)).toMatchObject({ possiblyCharged: true, run: { status: "interrupted", canRetry: true }, estimate: { keyterms: ["Juniper"] } });
    const unconfirmed = await postTranscribe(eventId, await quoteFor(eventId));
    expect(unconfirmed.status).toBe(409);
    expect((await unconfirmed.json()).error).toContain("may have been charged");
    await requestRun(eventId, true);
    // Cancelling that retry before it sends keeps the warning for the next one.
    finishJobs(eventId, "cancelled");
    expect(await getTranscript(eventId)).toMatchObject({ possiblyCharged: true, run: { status: "failed", canRetry: true } });
    expect((await postTranscribe(eventId, await quoteFor(eventId))).status).toBe(409);
  });

  test("a crash mid-request is never sent again: the next attempt, or the next look, marks it interrupted", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    const stop = new AbortController();
    const scribe = fakeScribe(() => {
      stop.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    await expect(runTranscribeJob(db, runId, stop.signal, { fetch: scribe.fetch })).rejects.toThrow();
    expect(runs(eventId)[0]).toMatchObject({ status: "sending", sent_at: expect.any(String) });
    // The runner requeues a stopped job; its next attempt must not send.
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "interrupted" });
    expect(scribe.sent).toHaveLength(1);
    finishJobs(eventId);

    // A hard crash leaves the job failed and the run sending: the card settles it.
    const crashed = await recording(90);
    const crashedRun = await requestRun(crashed);
    db.prepare("UPDATE call_transcripts SET sent_at = ? WHERE id = ?").run(new Date().toISOString(), crashedRun);
    finishJobs(crashed, "failed");
    expect(await getTranscript(crashed)).toMatchObject({ possiblyCharged: true, run: { status: "interrupted", canRetry: true } });

    // One whose job died before sending was never charged.
    const unsent = await recording(90);
    await requestRun(unsent);
    finishJobs(unsent, "failed");
    expect(await getTranscript(unsent)).toMatchObject({ possiblyCharged: false, run: { status: "failed", canRetry: true } });
  });

  test("the paid response is kept when it cannot be rendered, and the event is left as it was", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() => new Response('{"text":"quokka-marker","words":"not a list"}'));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(runs(eventId)[0]).toMatchObject({ status: "failed", response: '{"text":"quokka-marker","words":"not a list"}' });
    expect(content(eventId)).toBeNull();
    expect((await getTranscript(eventId)).run.canRetry).toBe(false);
  });

  test("a recording that gained text meanwhile keeps it", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    db.prepare("UPDATE events SET content = 'imported text' WHERE id = ?").run(eventId);
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(content(eventId)).toBe("imported text");
    expect(runs(eventId)[0]?.response).not.toBeNull();
    expect((await getTranscript(eventId)).unavailable).toBe("This recording already has text");
  });

  test("the balance is read again before sending, and a run the plan can no longer pay for is not sent", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE), 20);
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(scribe.sent).toEqual([]);
    expect(runs(eventId)[0]).toMatchObject({ status: "failed", sent_at: null, error: "This needs about 35 credits and the plan has 20 left; nothing was sent" });
    expect((await getTranscript(eventId)).run.canRetry).toBe(true);
  });

  test("a response that arrives after the run was settled as interrupted still reaches the event", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(() => {
      // The job is reclaimed while the request is out, and the card settles the run.
      db.prepare("UPDATE call_transcripts SET status = 'interrupted' WHERE id = ?").run(runId);
      return Response.json(SCRIBE_RESPONSE);
    });
    await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch });
    finishJobs(eventId);
    expect(runs(eventId)[0]?.status).toBe("done");
    expect(content(eventId)).toContain("Hello, this is Alex.");
  });

  test("a retry confirmed before an answer arrived is refused once it has, even an unreadable one", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ? WHERE id = ?").run(new Date().toISOString(), runId);
    finishJobs(eventId, "failed");
    const quote = await quoteFor(eventId);
    // The answer is saved while this press's balance is read.
    balanceSpy?.mockRestore();
    balanceSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      db.prepare("UPDATE call_transcripts SET response = '{}' WHERE id = ?").run(runId);
      return Response.json({ character_count: 0, character_limit: 100_000 });
    }) as unknown as typeof fetch);
    expect((await postTranscribe(eventId, quote, true)).status).toBe(409);
    expect(runs(eventId)).toHaveLength(1);
    expect(runs(eventId)[0]).toMatchObject({ status: "failed", is_current: 1 });
  });

  test("a late response to an attempt a retry has replaced is kept but never written", async () => {
    const eventId = await recording(90);
    const first = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ? WHERE id = ?").run(new Date().toISOString(), first);
    finishJobs(eventId, "failed");
    const retry = await requestRun(eventId, true);
    await runTranscribeJob(db, retry, new AbortController().signal, { fetch: fakeScribe(() => Response.json(SCRIBE_RESPONSE)).fetch });
    finishJobs(eventId);
    const before = content(eventId);
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify({ language_code: "en", text: "", words: [{ text: "Unrelated.", start: 1, end: 2, type: "word", speaker_id: "speaker_0" }] }), first);
    expect((await getTranscript(eventId)).newVersion).toBeNull();
    expect(runs(eventId).map((row) => [row.status, row.is_current])).toEqual([["interrupted", 0], ["done", 1]]);
    expect(content(eventId)).toBe(before);
  });

  test("a late response saved by a job that stopped before finishing the run is finished when the recording is next looked at", async () => {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    // Settled as interrupted while the request was out; the response was saved, then the service stopped.
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, response = ? WHERE id = ?").run(new Date().toISOString(), JSON.stringify(SCRIBE_RESPONSE), runId);
    finishJobs(eventId, "failed");
    const transcript = await getTranscript(eventId);
    expect(transcript.run).toMatchObject({ status: "done" });
    expect(transcript.possiblyCharged).toBe(false);
    expect(content(eventId)).toContain("Hello, this is Alex.");
  });
});

describe("naming the speakers", () => {
  async function transcribed(response: unknown = SCRIBE_RESPONSE, speakerLimit?: number, contact?: string): Promise<number> {
    const eventId = await recording(90, contact);
    const runId = await requestRun(eventId, false, undefined, speakerLimit);
    const scribe = fakeScribe(() => Response.json(response));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(eventId);
    return eventId;
  }

  /** The names stored on the event's run, as an editor showing them would send back. */
  function storedNames(eventId: number): Record<string, string> {
    const row = db.prepare("SELECT speaker_names FROM call_transcripts WHERE event_id = ? AND is_current = 1").get(eventId) as { speaker_names: string | null } | null;
    return row?.speaker_names ? JSON.parse(row.speaker_names) : {};
  }

  function patchNames(eventId: number, names: unknown, previous: unknown = storedNames(eventId)) {
    return patchSpeakers(eventId, { names, previous, runId: currentRun(db, eventId)?.id });
  }

  function fts(term: string): number[] {
    return (db.prepare("SELECT rowid FROM events_fts WHERE events_fts MATCH ?").all(`"${term}"`) as { rowid: number }[]).map((row) => row.rowid);
  }

  function eventRow(eventId: number) {
    return db.prepare("SELECT title, people, raw_data, timestamp, duration_ms FROM events WHERE id = ?").get(eventId);
  }

  function counts() {
    return db.prepare("SELECT (SELECT COUNT(*) FROM contacts) AS contacts, (SELECT COUNT(*) FROM identities) AS identities").get();
  }

  test("replaces selected phrases, edits inside an earlier replacement and undoes one batch at a time", async () => {
    const eventId = await transcribed(scribeLines([
      ["a", 1, "👋 Dr. Grey, Dr. Grey and Dr. Grey."], ["b", 41, "Ask Dr. Grey!"],
    ]));
    const original = currentRun(db, eventId)!;
    const initial = content(eventId);
    const fetched = balanceSpy?.mock.calls.length;
    const jobs = jobsFor(eventId);
    const apply = async (correction: unknown) => {
      const { revision } = (await getTranscript(eventId)).run;
      const response = await patchSpeakers(eventId, { runId: original.id, revision, correction });
      expect(response.status).toBe(200);
      return (await response.json()).run;
    };
    const first = await apply({ find: "Dr. Grey", replace: "O’Connor from R&D", matches: [3, 0, 2] });
    expect(first.correctionCount).toBe(1);
    expect(first.turns).toMatchObject([
      { start: 1, text: "👋 O’Connor from R&D, Dr. Grey and O’Connor from R&D." },
      { start: 41, text: "Ask O’Connor from R&D!" },
    ]);
    expect(first.speakers[1].samples).toEqual([first.turns[1].text]);
    expect(fts("Connor")).toContain(eventId);
    expect(fts("Grey")).toContain(eventId);
    const edited = await apply({ find: "R&D", replace: "Research", matches: [1] });
    expect(edited.correctionCount).toBe(2);
    expect(edited.turns[0].text).toBe("👋 O’Connor from R&D, Dr. Grey and O’Connor from Research.");
    expect(fts("Research")).toContain(eventId);
    expect((await apply({ undo: true })).turns).toEqual(first.turns);
    expect(fts("Research")).not.toContain(eventId);
    expect(currentRun(db, eventId)!.response).toBe(original.response);
    expect((await apply({ undo: true })).correctionCount).toBeUndefined();
    expect(currentRun(db, eventId)).toEqual(original);
    expect(content(eventId)).toBe(initial);
    expect(fts("Connor")).not.toContain(eventId);
    expect(balanceSpy?.mock.calls.length).toBe(fetched);
    expect(jobsFor(eventId)).toEqual(jobs);
  });

  test("speaker and text corrections restore independently, even when adjacent turns now share a speaker", async () => {
    const eventId = await transcribed();
    const original = currentRun(db, eventId)!;
    const apply = async (change: object) => {
      const { revision } = (await getTranscript(eventId)).run;
      const response = await patchSpeakers(eventId, { runId: original.id, revision, ...change });
      expect(response.status).toBe(200);
      return (await response.json()).run;
    };
    const correction = { find: "Alex", replace: "Riley", matches: [0, 1] };
    const moved = { previous: {}, edit: { from: 1, through: 1, target: { id: "speaker_0" } } };
    const restored = { previous: {}, edit: { ...moved.edit, target: null } };
    const undo = { correction: { undo: true } };
    const words = await apply({ correction });
    const both = await apply(moved);
    expect(both.turns).toMatchObject([
      { speakerId: "speaker_0", text: "Hello, this is Riley." },
      { speakerId: "speaker_0", text: "Hi Riley, quokka-marker here." },
    ]);
    expect((await apply(restored)).turns).toEqual(words.turns);
    await apply(undo);
    const speakers = await apply(moved);
    expect((await apply({ correction })).turns).toEqual(both.turns);
    expect((await apply(undo)).turns).toEqual(speakers.turns);
    await apply(restored);
    expect(currentRun(db, eventId)).toEqual(original);
  });

  test("rejects malformed, stale and conflicting word edits without changing saved text", async () => {
    const eventId = await transcribed(SCRIBE_RESPONSE, undefined, "07700900791");
    const { id: runId, revision } = (await getTranscript(eventId)).run;
    const correction = { find: "Alex", replace: "Riley", matches: [0] };
    const request = { runId, revision, correction };
    for (const bad of [{ matches: [] }, { matches: [0, 0] }, { matches: ["0"] }, { matches: [0, 2] },
      { find: "Ale" }, { replace: "Alex" }, { replace: "two\nlines" }, { undo: true }]) {
      expect((await patchSpeakers(eventId, { ...request, correction: { ...correction, ...bad } })).status).toBe(400);
    }
    expect((await patchSpeakers(eventId, { ...request, names: {} })).status).toBe(400);
    expect((await patchSpeakers(eventId, { ...request, correction: { undo: true } })).status).toBe(409);
    expect((await patchSpeakers(eventId, { runId, correction })).status).toBe(409);
    const edited = await patchSpeakers(eventId, request);
    expect(edited.status).toBe(200);
    expect((await patchSpeakers(eventId, request)).status).toBe(409);
    expect((await patchSpeakers(eventId, { ...request, correction: { undo: true } })).status).toBe(409);
    const saved = currentRun(db, eventId);
    db.run("UPDATE events SET content = 'External text' WHERE id = ?", [eventId]);
    const stale = { ...request, revision: (await edited.json()).run.revision };
    expect((await patchSpeakers(eventId, stale)).status).toBe(409);
    expect(content(eventId)).toBe("External text");
    expect(currentRun(db, eventId)).toEqual(saved);
  });

  test("a full correction history still permits undo", async () => {
    const eventId = await transcribed(scribeLines([["a", 1, "Green"]]), undefined, "07700900792");
    const { id: runId, revision } = (await getTranscript(eventId)).run;
    const replace = (find: string, replace: string) => ({ find, replace, matches: [0] });
    const first = await patchSpeakers(eventId, { runId, revision, correction: replace("Green", "Blue") });
    const second = await patchSpeakers(eventId, {
      runId, revision: (await first.json()).run.revision, correction: replace("Blue", "Green"),
    });
    expect(second.status).toBe(200);
    const edits = JSON.parse(currentRun(db, eventId)!.turn_speakers!);
    edits.batches = Array(250).fill(edits.batches).flat();
    db.run("UPDATE call_transcripts SET turn_speakers = ? WHERE id = ?", [JSON.stringify(edits), runId]);
    const full = { runId, revision: (await getTranscript(eventId)).run.revision };
    expect((await patchSpeakers(eventId, { ...full, correction: replace("Green", "Blue") })).status).toBe(400);
    const undone = await patchSpeakers(eventId, { ...full, correction: { undo: true } });
    expect((await undone.json()).run.correctionCount).toBe(499);
    expect(content(eventId)).toContain("Blue");
  });

  test("splits a menu from a handler, keeps other turns and restores the response exactly", async () => {
    const eventId = await transcribed(scribeLines([
      ["a", 0, "Say the department."], ["b", 3, "Repairs."], ["a", 6, "Please hold."],
      ["b", 9, "Hello?"], ["a", 12, "Repairs, how can I help?"],
    ]));
    const previous = { a: "Casey", b: OWNER };
    await patchNames(eventId, previous);
    const original = content(eventId);
    const run = currentRun(db, eventId)!;
    const seen = { runId: run.id, previous, revision: (await getTranscript(eventId)).run.revision };
    const edit = { from: 0, through: 2, target: { name: " Automated   system " } };
    const fetched = balanceSpy?.mock.calls.length;
    for (const bad of [{ from: -1 }, { through: 1 }, { through: 5 }, { from: 0.5 }, { target: { id: "missing" } }, { target: { name: "not:valid" } }]) {
      expect((await patchSpeakers(eventId, { ...seen, edit: { ...edit, ...bad } })).status).toBe(400);
    }
    expect(content(eventId)).toBe(original);
    const result = await patchSpeakers(eventId, { ...seen, edit });
    expect(result.status).toBe(200);
    const { run: split } = await result.json();
    const menu = split.turns[0].speakerId;
    expect(split.turns.map((turn: { speaker: string }) => turn.speaker)).toEqual(["Automated system", OWNER, "Automated system", OWNER, "Casey"]);
    expect(split.speakers).toContainEqual({ id: menu, label: "Speaker 3", name: "Automated system", turnCount: 2, samples: ["Say the department.", "Please hold."] });
    expect(content(eventId)).toContain("Casey: Repairs, how can I help?");
    expect(fts("Automated system")).toEqual([eventId]);
    const corrected = { runId: run.id, previous: { ...previous, [menu]: "Automated system" }, revision: split.revision };
    const rename = await patchSpeakers(eventId, { ...corrected, names: { ...corrected.previous, [menu]: "Menu" } });
    expect(rename.status).toBe(200);
    expect(fts("Automated system")).toEqual([]);
    expect(content(eventId)).toContain("Menu: Please hold.");
    const restore = await patchSpeakers(eventId, {
      runId: run.id, previous: { ...previous, [menu]: "Menu" }, revision: (await rename.json()).run.revision,
      edit: { from: 0, through: 2, target: null },
    });
    expect(restore.status).toBe(200);
    expect(currentRun(db, eventId)).toEqual(run);
    expect(content(eventId)).toBe(original);
    expect(balanceSpy?.mock.calls.length).toBe(fetched);
  });

  test("keeps a speaker's name through a rename while all their turns are assigned elsewhere", async () => {
    const eventId = await transcribed(scribeLines([
      ["a", 0, "Hello."], ["b", 3, "Hi."], ["a", 6, "Ready?"], ["b", 9, "Yes."],
    ]));
    const previous = { a: "Alice", b: "Bob" };
    const { run } = await (await patchNames(eventId, previous)).json();
    const edit = { from: 1, through: 3, target: { id: "a" } };
    const moved = await patchSpeakers(eventId, { runId: run.id, previous, revision: run.revision, edit });
    const { run: merged } = await moved.json();
    expect(merged.speakers).toMatchObject([{ id: "a", turnCount: 4 }, { id: "b", name: "Bob", turnCount: 0 }]);
    const names = { ...previous, a: "Casey" };
    const renamed = await patchSpeakers(eventId, { runId: run.id, previous, revision: merged.revision, names });
    expect(renamed.status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Casey", "Casey", "Casey", "Casey"]);
    const restored = await patchSpeakers(eventId, {
      runId: run.id, previous: names, revision: (await renamed.json()).run.revision, edit: { ...edit, target: null },
    });
    expect(restored.status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Casey", "Bob", "Casey", "Bob"]);
  });

  test("saved corrections cannot move to different words even when turn count and speaker order stay the same", async () => {
    const eventId = await transcribed(scribeSegments([["a", 2], ["b", 2], ["c", 2]]));
    const { run } = await getTranscript(eventId);
    const request = { runId: run.id, previous: {}, revision: run.revision, edit: { from: 0, through: 0, target: { id: "c" } } };
    const saved = (await (await patchSpeakers(eventId, request)).json()).run;
    expect(saved.turns[0]).toMatchObject({ speakerId: "c", text: "ax0 ax1" });
    const text = content(eventId);
    const recording = readRecordingEvent(db, eventId)!;
    // Simulate a new grouping rule including the next speaker's first word in turn zero.
    db.prepare("UPDATE call_transcripts SET response = json_set(response, '$.words[4].speaker_id', 'a') WHERE id = ?").run(run.id);
    const shifted = currentRun(db, eventId)!;
    expect(runTurns({ ...shifted, turn_speakers: null }, recording).map(turn => turn.text)).toEqual(["ax0 ax1 bx0", "bx1", "cx0 cx1"]);
    expect(() => runTurns(shifted, recording)).toThrow("The original transcript turns have changed");
    expect(() => comparisonWords(shifted, recording)).toThrow("The original transcript turns have changed");
    expect((await patchSpeakers(eventId, { ...request, revision: saved.revision })).status).toBe(409);
    expect(currentRun(db, eventId)).toEqual(shifted);
    expect(content(eventId)).toBe(text);
  });

  test("moving a single turn to its neighbour preserves both turns and refuses stale edits even with unchanged names", async () => {
    const eventId = await transcribed();
    const run = (await getTranscript(eventId)).run;
    const edit = { from: 0, through: 0, target: { id: "speaker_1" } };
    const request = { runId: run.id, previous: {}, revision: run.revision, edit };
    const moved = (await (await patchSpeakers(eventId, request)).json()).run;
    expect(moved.turns).toMatchObject([{ speakerId: "speaker_1", originalSpeakerId: "speaker_0" }, { speakerId: "speaker_1" }]);
    expect((await patchSpeakers(eventId, request)).status).toBe(409);
    expect((await patchNames(eventId, { speaker_1: OWNER })).status).toBe(409);
    expect((await patchSpeakers(eventId, { ...request, revision: moved.revision, runId: run.id + 1 })).status).toBe(409);
    db.prepare("UPDATE events SET content = 'External edit' WHERE id = ?").run(eventId);
    expect((await patchSpeakers(eventId, { ...request, revision: moved.revision, edit: { ...edit, target: null } })).status).toBe(409);
    expect(content(eventId)).toBe("External edit");
  });

  test("offers each speaker with its first lines, and names them in the card, the content and search without calling ElevenLabs", async () => {
    const eventId = await transcribed();
    const other = await transcribed();
    const before = { event: eventRow(eventId), counts: counts(), response: runs(eventId)[0]?.response };
    // Writes naming makes outside the run and the event's content would land here. Not TEMP: the API writes on its own connection.
    // Any update of an event re-derives its event_people rows, which moves each identity's count down and back up; nothing else may change.
    try {
    db.exec(`CREATE TABLE IF NOT EXISTS naming_side_writes (what TEXT)`);
    db.exec(`DELETE FROM naming_side_writes`);
    for (const [name, table, kind] of [["ident_i", "identities", "INSERT"], ["ident_d", "identities", "DELETE"], ["contacts_u", "contacts", "UPDATE"], ["contacts_i", "contacts", "INSERT"], ["contacts_d", "contacts", "DELETE"]]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS naming_${name} AFTER ${kind} ON ${table} BEGIN INSERT INTO naming_side_writes VALUES ('${kind} ${table}'); END`);
    }
    // An identity update other than its event count would land here too.
    db.exec(`CREATE TRIGGER IF NOT EXISTS naming_ident_u AFTER UPDATE ON identities WHEN NEW.contact_id IS NOT OLD.contact_id OR NEW.display_name IS NOT OLD.display_name OR NEW.platform IS NOT OLD.platform OR NEW.platform_id IS NOT OLD.platform_id BEGIN INSERT INTO naming_side_writes VALUES ('UPDATE identities'); END`);
    const peopleRows = () => db.prepare("SELECT person, source, timestamp, is_sender FROM event_people WHERE event_id = ? ORDER BY person").all(eventId);
    const identityCounts = () => db.prepare("SELECT platform, platform_id, event_count FROM identities ORDER BY id").all();
    const derived = { people: peopleRows(), counts: identityCounts() };

    const transcript = await getTranscript(eventId);
    expect(transcript.run.speakers).toEqual([
      { id: "speaker_0", label: "Speaker 1", name: null, turnCount: 1, samples: ["Hello, this is Alex."] },
      { id: "speaker_1", label: "Speaker 2", name: null, turnCount: 1, samples: ["Hi Alex, quokka-marker here."] },
    ]);

    // fetch is the fake balance here; naming must not reach it or anything else.
    const fetched = balanceSpy?.mock.calls.length;
    const res = await patchNames(eventId, { speaker_0: OWNER, speaker_1: "Morgan Testperson" });
    expect(res.status).toBe(200);
    const named = await res.json();
    expect(named.run.turns.map((turn: { speaker: string }) => turn.speaker)).toEqual([OWNER, "Morgan Testperson"]);
    expect(named.run.speakers.map((speaker: { label: string; name: string }) => [speaker.label, speaker.name])).toEqual([
      ["Speaker 1", OWNER],
      ["Speaker 2", "Morgan Testperson"],
    ]);
    expect(balanceSpy?.mock.calls.length).toBe(fetched);
    expect(content(eventId)).toMatch(new RegExp(`^10:\\d\\d ${OWNER}: Hello, this is Alex\\.\\n10:\\d\\d Morgan Testperson: Hi Alex, quokka-marker here\\.$`));
    expect(fts("Morgan Testperson")).toEqual([eventId]);

    // Only the names and the content changed: not the event's people, its other fields, the paid response, contacts or identities.
    expect({ event: eventRow(eventId), counts: counts(), response: runs(eventId)[0]?.response }).toEqual(before);
    expect(db.prepare("SELECT what FROM naming_side_writes").all()).toEqual([]);
    expect({ people: peopleRows(), counts: identityCounts() }).toEqual(derived);
    } finally {
      for (const name of ["ident_i", "ident_d", "ident_u", "contacts_u", "contacts_i", "contacts_d"]) db.exec(`DROP TRIGGER IF EXISTS naming_${name}`);
      db.exec("DROP TABLE IF EXISTS naming_side_writes");
    }
    expect(JSON.parse((db.prepare("SELECT speaker_names FROM call_transcripts WHERE event_id = ?").get(eventId) as { speaker_names: string }).speaker_names))
      .toEqual({ speaker_0: OWNER, speaker_1: "Morgan Testperson" });
    // The other call is untouched.
    expect(content(other)).toMatch(/Speaker 1: Hello/);
    expect((await getTranscript(other)).run.speakers.every((speaker: { name: string | null }) => speaker.name === null)).toBe(true);

    // Renaming rewrites the content, and search follows.
    expect((await patchNames(eventId, { speaker_0: OWNER, speaker_1: "Riley Placeholder" })).status).toBe(200);
    expect(content(eventId)).toContain("Riley Placeholder: Hi Alex");
    expect(fts("Morgan Testperson")).toEqual([]);
    expect(fts("Riley Placeholder")).toEqual([eventId]);

    // Clearing goes back to the numbered speakers, exactly as first rendered.
    const first = content(other)?.replace(/^10:\d\d/gm, "") ?? "";
    expect((await patchNames(eventId, {})).status).toBe(200);
    expect(content(eventId)?.replace(/^10:\d\d/gm, "")).toBe(first);
    expect(runs(eventId)[0]).toMatchObject({ status: "done" });
  });

  test("refuses names it cannot use, with fixed text that does not repeat them", async () => {
    const eventId = await transcribed();
    const original = content(eventId);
    for (const [names, status] of [
      [{ speaker_0: "Casey: Placeholder" }, 400],
      [{ speaker_0: "Casey\u0007Placeholder" }, 400],
      [{ speaker_0: "Casey\u202ePlaceholder" }, 400],
      [{ speaker_0: "Casey\u200fPlaceholder" }, 400],
      [{ speaker_0: "Casey\ud800Placeholder" }, 400],
      [Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`speaker_${i}`, "Casey Placeholder"])), 400],
      [{ speaker_0: "   " }, 400],
      [{ speaker_0: "x".repeat(81) }, 400],
      [{ speaker_9: "Casey Placeholder" }, 400],
      [["Casey Placeholder"], 400],
      [{ speaker_0: 7 }, 400],
    ] as const) {
      const res = await patchNames(eventId, names);
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain("Casey");
    }
    const huge = await app.request(`/api/call-recordings/${eventId}/transcript`, { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ names: { speaker_0: "Casey".repeat(8000) }, previous: {}, runId: currentRun(db, eventId)?.id }) });
    expect(huge.status).toBe(413);
    const proto = await app.request(`/api/call-recordings/${eventId}/transcript`, { method: "PATCH", headers: JSON_HEADERS, body: '{"names":{"__proto__":"Casey Placeholder"},"previous":{}}' });
    expect(proto.status).toBe(400);
    expect(content(eventId)).toBe(original);

    // A recording with no finished transcript has nothing to name.
    const pending = await recording(90);
    expect((await patchNames(pending, { speaker_0: "Casey Placeholder" })).status).toBe(409);
    expect((await app.request("/api/call-recordings/999999999/transcript", { method: "PATCH", headers: JSON_HEADERS, body: "{}" })).status).toBe(404);
  });

  test("keeps zero-width joiners and soft hyphens that belong to a name", async () => {
    const eventId = await transcribed();
    const name = "Sam\u200cPlace\u00adholder";
    expect((await patchNames(eventId, { speaker_0: name })).status).toBe(200);
    expect(content(eventId)).toContain(`${name}: Hello`);
  });

  test("refuses to replace saved names it cannot read, leaving them and the text exactly as they were", async () => {
    const eventId = await transcribed();
    const original = content(eventId);
    for (const corrupt of ["{not json", JSON.stringify({ speaker_0: 7 }), JSON.stringify(["Casey"])]) {
      db.prepare("UPDATE call_transcripts SET speaker_names = ? WHERE event_id = ?").run(corrupt, eventId);
      const res = await patchNames(eventId, { speaker_0: "Casey Placeholder" }, {});
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("The saved names cannot be read, so they were left as they are");
      expect(runs(eventId)[0]?.speaker_names).toBe(corrupt);
      expect(content(eventId)).toBe(original);
    }
  });

  test("a local caller correction takes precedence for suggestions until removed", async () => {
    const id = await transcribed();
    const caller = db.query<{ id: number }, [string]>("SELECT id FROM contacts WHERE display_name = ?").get(CALLER)!;
    const replacement = Number(db.run("INSERT INTO contacts (display_name) VALUES ('Robin Example')").lastInsertRowid);
    const path = `/api/transcription/vocabulary?recording=${id}`;
    const contacts = async () => (await (await app.request(path)).json()).contacts;
    const edit = async (previous: number[], contacts: number[]) => {
      const res = await app.request(`/api/recordings/${id}/contacts`, {
        method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ previous, contacts }),
      });
      expect(res.status).toBe(200);
    };
    const original = content(id);
    const list = getAppStateDb().run("INSERT INTO scribe_vocabulary (title, terms, contact_id) VALUES ('Workshop', '[]', ?)", [caller.id]).lastInsertRowid;
    const suggested = async () => (await (await app.request(path)).json()).lists.find((row: { id: number }) => row.id === Number(list)).suggested;
    try {
      expect(await contacts()).toEqual([{ id: caller.id, name: CALLER }]);
      expect(await suggested()).toBe(true);
      await edit([], [replacement]);
      expect(await contacts()).toEqual([{ id: replacement, name: "Robin Example" }]);
      expect(await suggested()).toBe(false);
      const transcript = await getTranscript(id);
      expect(transcript.parties.others).toEqual(["Robin Example"]);
      expect(transcript.estimate.keyterms).toEqual([OWNER, CALLER]);
      const library = await (await app.request("/api/recordings?q=Robin")).json();
      expect(library.recordings).toContainEqual(expect.objectContaining({ id, contacts: await contacts() }));
      expect(content(id)).toBe(original);
      await edit([replacement], []);
      expect(await suggested()).toBe(true);
      expect((await getTranscript(id)).parties.others).toEqual([CALLER]);
      db.run("UPDATE events SET people = json_insert(people, '$[#]', 'phone:owner-test') WHERE id = ?", [id]);
      expect(await suggested()).toBe(true);
      db.run("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('phone', 'second-example', ?)", [replacement]);
      db.run("UPDATE events SET people = json_insert(people, '$[#]', 'phone:second-example') WHERE id = ?", [id]);
      expect(await suggested()).toBe(false);
      await edit([], [caller.id]);
      expect(await suggested()).toBe(true);
      expect((await getTranscript(id)).parties.allOthers).toBe(true);
      db.run("UPDATE contacts SET hidden = 1 WHERE id = ?", [replacement]);
      expect(await suggested()).toBe(false);
      expect((await getTranscript(id)).parties).toEqual({ self: OWNER, others: [CALLER], allOthers: false });
    } finally {
      getAppStateDb().run("DELETE FROM scribe_vocabulary WHERE id = ?", [list]);
      db.run("DELETE FROM identities WHERE contact_id = ?", [replacement]);
      db.run("DELETE FROM contacts WHERE id = ?", [replacement]);
    }
  });

  test("a hidden third party is neither proposed nor ruled out when naming speakers", async () => {
    const id = await transcribed();
    const hidden = db.prepare("INSERT INTO contacts (display_name, hidden) VALUES ('Hidden participant', 1) RETURNING id").get() as { id: number };
    try {
      db.run("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('phone', 'extra-synthetic', ?)", [hidden.id]);
      db.run("UPDATE events SET people = json_insert(people, '$[#]', 'phone:extra-synthetic') WHERE id = ?", [id]);
      const transcript = await getTranscript(id);
      expect(transcript.estimate.keyterms).toEqual([OWNER, CALLER]);
      expect(transcript.parties).toEqual({ self: OWNER, others: [CALLER], allOthers: false });
    } finally {
      db.run("DELETE FROM identities WHERE contact_id = ?", [hidden.id]);
      db.run("DELETE FROM contacts WHERE id = ?", [hidden.id]);
    }
  });

  test("offers only names a save accepts, and the owner once", async () => {
    const eventId = await transcribed();
    const caller = db.prepare("SELECT c.id FROM contacts c WHERE c.display_name = ?").get(CALLER) as { id: number };
    try {
      db.prepare("UPDATE contacts SET display_name = ? WHERE id = ?").run("Jordan: Example", caller.id);
      expect((await getTranscript(eventId)).parties).toEqual({ self: OWNER, others: [], allOthers: false });
      db.prepare("UPDATE contacts SET display_name = ? WHERE id = ?").run(OWNER, caller.id);
      expect((await getTranscript(eventId)).parties).toEqual({ self: OWNER, others: [], allOthers: true });
    } finally {
      db.prepare("UPDATE contacts SET display_name = ? WHERE id = ?").run(CALLER, caller.id);
    }
  });

  test("refuses a replacement made from a stale view, so names saved meanwhile are kept", async () => {
    const eventId = await transcribed();
    expect((await patchNames(eventId, { speaker_0: "Casey Placeholder" }, {})).status).toBe(200);
    // Another window still showing no names tries to name the other speaker, or to clear.
    for (const names of [{ speaker_1: "Riley Placeholder" }, {}]) {
      const stale = await patchNames(eventId, names, {});
      expect(stale.status).toBe(409);
      expect((await stale.json()).error).toBe("The names were changed in another window; check them and try again");
    }
    expect(storedNames(eventId)).toEqual({ speaker_0: "Casey Placeholder" });
    expect(content(eventId)).toContain("Casey Placeholder: Hello");
  });

  /** The speaker of each line of the event's stored text. */
  function speakersIn(eventId: number): string[] {
    return (content(eventId) ?? "").split("\n").map((line) => line.slice(6, line.indexOf(":", 6)));
  }

  /** Writes the event's text as it was rendered before stray speakers were folded. */
  function writeUnfolded(eventId: number) {
    const run = currentRun(db, eventId);
    const recording = readRecordingEvent(db, eventId);
    if (!run || !recording) throw new Error("no transcript");
    db.prepare("UPDATE events SET content = ? WHERE id = ?").run(renderContent(runTurns(run, recording, undefined, false)), eventId);
  }

  test.each([null, 4, 32])("keeps a brief third voice when regenerating with speaker limit %s", async (limit) => {
    const response = scribeSegments([["speaker_0", 25], ["speaker_2", 1], ["speaker_1", 25]]);
    const eventId = await transcribed(response, 2);
    const first = (await getTranscript(eventId)).run;
    expect(first.speakerLimit).toBe(2);
    expect(first.speakers).toHaveLength(2);
    const runId = await requestRun(eventId, false, undefined, limit);
    const scribe = fakeScribe(() => Response.json(response));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(eventId);
    if (limit === null) expect(scribe.sent[0]?.fields.num_speakers).toBeUndefined();
    else expect(scribe.sent[0]?.fields.num_speakers).toEqual([String(limit)]);
    const comparison = await (await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${runId}`)).json();
    expect(comparison.current).toMatchObject({ speakerLimit: 2, speakerCount: 2 });
    expect(comparison.other).toMatchObject({ speakerLimit: limit, speakerCount: 3 });
    expect(comparison.stretches).toHaveLength(1);
    expect(comparison.stretches[0]).toMatchObject({ start: 0, end: 21, changed: 0 });
    expect(comparison.stretches[0].current).toHaveLength(2);
    expect(comparison.stretches[0].other).toHaveLength(3);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2"]);
    const choice = await app.request(`/api/call-recordings/${eventId}/transcript/current`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ runId, currentRunId: first.id, newVersion: { id: runId, status: "done" } }),
    });
    expect(choice.status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2", "Speaker 3"]);
    expect((await patchNames(eventId, { speaker_2: "Operator" })).status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Operator", "Speaker 3"]);
  });

  test("folds a stray speaker on the card, and into text written before strays were folded on the next naming", async () => {
    const response = scribeSegments([["speaker_0", 400], ["speaker_2", 3], ["speaker_1", 400]]);
    const eventId = await transcribed(response, 2);
    const run = runs(eventId)[0];
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2"]);
    // As an earlier version wrote it: the stray as a speaker of its own.
    writeUnfolded(eventId);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2", "Speaker 3"]);

    const transcript = await getTranscript(eventId);
    expect(transcript.run.turns.map((turn: { speaker: string }) => turn.speaker)).toEqual(["Speaker 1", "Speaker 2"]);
    expect(transcript.run.speakers.map((speaker: { id: string }) => speaker.id)).toEqual(["speaker_0", "speaker_1"]);
    // The stray cannot be named, being folded.
    expect((await patchNames(eventId, { speaker_2: "Morgan Testperson" })).status).toBe(400);

    expect((await patchNames(eventId, { speaker_0: OWNER, speaker_1: "Morgan Testperson" })).status).toBe(200);
    expect(speakersIn(eventId)).toEqual([OWNER, "Morgan Testperson"]);
    expect(runs(eventId)[0]?.response).toBe(run?.response);
  });

  test("keeps a stray speaker the owner named before strays were folded", async () => {
    const eventId = await transcribed(scribeSegments([["speaker_0", 400], ["speaker_2", 3], ["speaker_1", 400]]), 2);
    // Named while it was still shown, by an earlier version.
    db.prepare("UPDATE call_transcripts SET speaker_names = ? WHERE event_id = ? AND is_current = 1")
      .run(JSON.stringify({ speaker_0: OWNER, speaker_1: "Morgan Testperson", speaker_2: "Sam Placeholder" }), eventId);
    writeUnfolded(eventId);

    const transcript = await getTranscript(eventId);
    expect(transcript.run.speakers.map((speaker: { label: string; name: string }) => [speaker.label, speaker.name])).toEqual([
      ["Speaker 1", OWNER],
      ["Speaker 2", "Sam Placeholder"],
      ["Speaker 3", "Morgan Testperson"],
    ]);
    // Clearing the names lets it fold.
    expect(speakersIn(eventId)).toEqual([OWNER, "Sam Placeholder", "Morgan Testperson"]);
    expect((await patchNames(eventId, {})).status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2"]);
  });

  test("clearing names keeps corrections anchored even across a formerly named stray", async () => {
    const eventId = await transcribed(scribeSegments([["a", 400], ["stray", 3], ["b", 400]]), 2);
    db.prepare("UPDATE call_transcripts SET speaker_names = ? WHERE event_id = ?").run(JSON.stringify({ stray: "Sam" }), eventId);
    writeUnfolded(eventId);
    const run = (await getTranscript(eventId)).run;
    const response = await patchSpeakers(eventId, {
      runId: run.id, previous: { stray: "Sam" }, revision: run.revision, edit: { from: 2, through: 2, target: { name: "Casey" } },
    });
    const moved = (await response.json()).run;
    const clear = await patchSpeakers(eventId, {
      runId: run.id, previous: { stray: "Sam", [moved.turns[2].speakerId]: "Casey" }, revision: moved.revision, names: {},
    });
    expect(clear.status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2", "Speaker 4"]);
    const corrected = await patchSpeakers(eventId, {
      runId: run.id, revision: (await clear.json()).run.revision, correction: { find: "strayx0", replace: "Hello", matches: [0] },
    });
    const restore = await patchSpeakers(eventId, {
      runId: run.id, previous: {}, revision: (await corrected.json()).run.revision, edit: { from: 2, through: 2, target: null },
    });
    expect(restore.status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2", "Speaker 3"]);
    expect(content(eventId)).toContain("Speaker 2: Hello");
    const undone = await patchSpeakers(eventId, { runId: run.id, revision: (await restore.json()).run.revision, correction: { undo: true } });
    expect(undone.status).toBe(200);
    expect(speakersIn(eventId)).toEqual(["Speaker 1", "Speaker 2"]);
  });

  test("leaves the event alone when its text is no longer what the transcript rendered", async () => {
    const eventId = await transcribed();
    db.prepare("UPDATE events SET content = ? WHERE id = ?").run("Text written by something else", eventId);
    const res = await patchNames(eventId, { speaker_0: "Casey Placeholder" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("The recording's text has changed since it was transcribed, so it was left as it was");
    expect(content(eventId)).toBe("Text written by something else");
    expect(runs(eventId)[0]?.speaker_names).toBeNull();
  });
});

/** A synthetic Scribe response: each line is a speaker saying `text` from `start` seconds, a word every 0.3 s. */
function scribeLines(lines: [speaker: string, start: number, text: string][]) {
  const words: unknown[] = [];
  for (const [speaker, start, text] of lines) {
    text.split(" ").forEach((word, i) => {
      if (i > 0) words.push({ text: " ", start: start + i * 0.3 - 0.05, end: start + i * 0.3, type: "spacing", speaker_id: speaker });
      words.push({ text: word, start: start + i * 0.3, end: start + i * 0.3 + 0.25, type: "word", speaker_id: speaker });
    });
  }
  return { language_code: "en", text: "", words };
}

const FIRST_VERSION = scribeLines([
  ["speaker_0", 1, "Hi, have you got a minute about the flat?"],
  ["speaker_1", 4, "Yeah, go on."],
  ["speaker_0", 40, "The agent can do Thursday after six."],
  ["speaker_0", 70, "Right, I will tell them half six."],
]);
// The quieter speaker heard where the first version missed them.
const LEVELLED_VERSION = scribeLines([
  ["speaker_0", 1, "Hi, have you got a minute about the flat?"],
  ["speaker_1", 4, "Yeah, go on."],
  ["speaker_0", 40, "The agent can do Thursday after six."],
  ["speaker_1", 45, "Six is fine, but can we make it half past?"],
  ["speaker_0", 70, "Right, I will tell them half six."],
]);

describe("comparing versions", () => {
  test("the same words at slightly different times, or in different case and punctuation, do not differ", () => {
    const shifted = scribeLines([
      ["speaker_0", 1.4, "hi have you got a minute about the flat"],
      ["speaker_1", 4.2, "Yeah, go on."],
      // Across a window's edge from where the first version put it.
      ["speaker_0", 39.4, "The agent can do Thursday after six."],
      ["speaker_0", 70.3, "Right, I will tell them half six."],
    ]);
    expect(compareTranscripts(labelledWords(FIRST_VERSION), labelledWords(shifted), true)).toEqual([]);
  });

  test("renaming speakers and swapping their ids does not count as a voice change", () => {
    const a = scribeLines([["x", 1, "Hello."], ["y", 2, "Hi."]]);
    const b = scribeLines([["y", 1, "Hello."], ["x", 2, "Hi."]]);
    expect(compareTranscripts(labelledWords(a, { x: "Alex" }), labelledWords(b), true)).toEqual([]);
  });

  test("names carry over to the speaker talking at the same time, and only where that is clear", () => {
    const names = { speaker_0: "Sam Example", speaker_1: "Alex Example" };
    // The other transcript numbered the speakers the other way round.
    const swapped = scribeLines([
      ["speaker_1", 1, "Hi, have you got a minute about the flat?"],
      ["speaker_0", 4, "Yeah, go on, I am just walking back."],
      ["speaker_1", 40, "The agent can do Thursday after six."],
      ["speaker_1", 70, "Right, I will tell them half six."],
    ]);
    // The first version's speaker_1 says only three different words, too few to say who the new speaker_0 is.
    expect(carriedNames(labelledWords(FIRST_VERSION), names, labelledWords(swapped))).toEqual({ speaker_1: "Sam Example" });
    // Two speakers who both talk over one named speaker: neither takes the name.
    const split = scribeLines([
      ["speaker_0", 1, "Hi, have you got a minute"],
      ["speaker_2", 2.6, "about the flat?"],
      ["speaker_0", 40, "The agent can do Thursday"],
      ["speaker_2", 41.3, "after six."],
      ["speaker_0", 70, "Right, I will tell"],
      ["speaker_2", 71.3, "them half six."],
    ]);
    expect(carriedNames(labelledWords(FIRST_VERSION), names, labelledWords(split))).toEqual({});
    // Unnamed speakers lend no name.
    expect(carriedNames(labelledWords(FIRST_VERSION), {}, labelledWords(swapped))).toEqual({});
    // Five words matched to one word of the named speaker are one match, not five.
    const one = scribeLines([["speaker_0", 10, "Hello."]]);
    const crowd = scribeLines([["speaker_1", 10.2, "a b c d e"]]);
    expect(carriedNames(labelledWords(one), { speaker_0: "Sam Example" }, labelledWords(crowd))).toEqual({});
    // Two speakers who would both take the same name, from two speakers given it, take none.
    const both = scribeLines([["speaker_0", 1, "one two three four five six"], ["speaker_1", 10, "seven eight nine ten eleven twelve"]]);
    expect(carriedNames(labelledWords(both), { speaker_0: "Sam", speaker_1: "Alex" }, labelledWords(both))).toEqual({ speaker_0: "Sam", speaker_1: "Alex" });
    expect(carriedNames(labelledWords(both), { speaker_0: "Sam", speaker_1: "Sam" }, labelledWords(both))).toEqual({});
  });

  test("lists at most the stretches that differ most, in time order, joining neighbours", () => {
    const none = scribeLines([["speaker_0", 1, "Hello."]]);
    // Twenty differing windows in a row join into stretches of at most three.
    const run = Array.from({ length: 20 }, (_, i): [string, number, string] => ["speaker_1", i * 30 + 10, `extra words number ${i}`]);
    const joined = compareTranscripts(labelledWords(none), labelledWords(scribeLines(run)));
    expect(joined.map((stretch) => stretch.start)).toEqual([0, 90, 180, 270, 360, 450, 540]);
    // Each plays to the end of the last word in it.
    expect(joined.map((stretch) => stretch.end)).toEqual([72, 162, 252, 342, 432, 522, 582]);
    // Thirty apart, the twelve that differ most are kept, in time order.
    const apart = Array.from({ length: 30 }, (_, i): [string, number, string] => ["speaker_1", i * 60 + 10, `extra words number ${i}${i % 5 === 0 ? " and some more" : ""}`]);
    const kept = compareTranscripts(labelledWords(none), labelledWords(scribeLines(apart)));
    expect(kept).toHaveLength(12);
    expect(kept.filter((stretch) => stretch.changed >= 7)).toHaveLength(6);
    expect(kept.map((stretch) => stretch.start)).toEqual([...kept.map((stretch) => stretch.start)].sort((a, b) => a - b));
  });
});

describe("new versions", () => {
  async function runJob(eventId: number, response: unknown, respond?: () => Response) {
    const runId = await requestRun(eventId);
    const scribe = fakeScribe(respond ?? (() => Response.json(response)));
    const result = await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch });
    finishJobs(eventId);
    return { runId, result };
  }

  /** A recording transcribed once, with its first speaker named. */
  async function transcribedOnce(contact?: string): Promise<{ eventId: number; firstId: number }> {
    const eventId = await recording(90, contact);
    const { runId } = await runJob(eventId, FIRST_VERSION);
    const named = await app.request(`/api/call-recordings/${eventId}/transcript`, {
      method: "PATCH",
      headers: JSON_HEADERS,
      body: JSON.stringify({ names: { speaker_0: OWNER }, previous: {}, runId }),
    });
    expect(named.status).toBe(200);
    return { eventId, firstId: runId };
  }

  async function choose(eventId: number, runId: number, currentRunId: number) {
    const shown = (await getTranscript(eventId)).newVersion;
    return app.request(`/api/call-recordings/${eventId}/transcript/current`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ runId, currentRunId, newVersion: shown && { id: shown.id, status: shown.status } }),
    });
  }

  describe("corrected terms", () => {
    let contact: number;
    function linkPhones(first: string, second: string) {
      const numbers = [first, second];
      contact = Number(db.run("INSERT INTO contacts (display_name) VALUES ('Morgan Example')").lastInsertRowid);
      for (const number of numbers) {
        db.run("INSERT INTO identities (platform, platform_id, contact_id) VALUES ('phone', ?, ?)", [number, contact]);
      }
      return numbers;
    }
    afterEach(() => {
      db.run("UPDATE contacts SET hidden = 0 WHERE is_self = 1");
      db.run("DELETE FROM identities WHERE contact_id = ?", [contact]);
      db.run("DELETE FROM contacts WHERE id = ?", [contact]);
    });

    async function change(id: number, find?: string, replace?: string, matches = [0]) {
      const run = (await getTranscript(id)).run;
      const correction = find ? { find, replace, matches } : { undo: true };
      const response = await patchSpeakers(id, { runId: run.id, revision: run.revision, correction });
      expect(response.status).toBe(200);
    }

    test("only active spellings from an earlier chosen version can affect a new quote", async () => {
      const numbers = linkPhones("+447700900780", "+447700900781");
      const before = await recording(90, numbers[1]);
      const source = await recording(90, numbers[0]);
      const target = await recording(90, numbers[1]);
      const { runId } = await runJob(source, scribeLines([["a", 1, "Hi Vale Vale Maple Lane"]]));
      await change(source, "Vale", "Maple Lane", [0, 1]);
      await change(source, "Hi", "Hello there");
      await change(source, "Lane", "Park");
      const suggested = await getTranscript(target);
      expect(suggested.correctedTerms).toEqual(["Park", "Hello there", "Maple Lane"]);
      expect(suggested.estimate.keyterms).toEqual([OWNER, "Morgan Example", "Park", "Hello there", "Maple Lane"]);
      await change(source, "Lane", "Park");
      // The untouched original "Maple Lane" is not a correction.
      expect((await getTranscript(target)).correctedTerms).toEqual(["Park", "Hello there"]);
      expect((await getTranscript(before)).correctedTerms).toBeUndefined();
      const second = await runJob(source, FIRST_VERSION);
      expect((await choose(source, second.runId, runId)).status).toBe(200);
      expect((await getTranscript(target)).correctedTerms).toBeUndefined();
      expect((await choose(source, runId, second.runId)).status).toBe(200);
      expect((await getTranscript(target)).correctedTerms).toEqual(["Park", "Hello there"]);
      const estimate = await (await submitTerms(target, "/estimate", ["Manually selected"])).json();
      expect(estimate.keyterms).toEqual(["Manually selected"]);
      const fetched = balanceSpy?.mock.calls.length;
      await change(source);
      expect((await getTranscript(target)).estimate.keyterms).toEqual(suggested.estimate.keyterms);
      expect((await submitTerms(target, "", estimate)).status).toBe(409);
      expect(balanceSpy?.mock.calls.length).toBe(fetched);
      expect(jobsFor(target)).toEqual([]);
      const cleared = await requestWithTerms(target, []);
      const scribe = fakeScribe(() => Response.json(FIRST_VERSION));
      await runTranscribeJob(db, cleared, new AbortController().signal, { fetch: scribe.fetch });
      finishJobs(target);
      expect(scribe.sent[0]?.fields.keyterms).toBeUndefined();
      expect((await getTranscript(target)).estimate.keyterms).toEqual([]);
      expect((await getTranscript(target)).correctedTerms).toBeUndefined();
      const next = await recording(90, numbers[1]);
      await runJob(next, SCRIBE_RESPONSE);
      for (let i = 0; i < 3; i++) await change(source);
      const latest = await getTranscript(await recording(90, numbers[1]));
      expect(latest.correctedTerms).toBeUndefined();
      expect(latest.estimate.keyterms).toEqual([OWNER, "Morgan Example"]);
      expect((await getTranscript(next)).estimate.keyterms).toEqual(suggested.estimate.keyterms);
    });

    test("only a single visible linked phone contact qualifies on both sides", async () => {
      const numbers = linkPhones("+447700900782", "+447700900783");
      const source = await recording(90, numbers[0]);
      const target = await recording(90, numbers[1]);
      await runJob(source, SCRIBE_RESPONSE);
      await change(source, "Alex", "Allie");
      const terms = async () => (await getTranscript(target)).correctedTerms;
      for (const [index, id] of [source, target].entries()) {
        const peer = `phone:${numbers[index]}`;
        for (const other of [`phone:${NUMBER}`, "phone:unknown", `contact:${contact}:recording`]) {
          db.run("UPDATE events SET people = ? WHERE id = ?", [JSON.stringify([peer, other]), id]);
          expect(await terms()).toBeUndefined();
        }
        db.run("UPDATE events SET people = ? WHERE id = ?", [JSON.stringify([peer, "phone:owner-test"]), id]);
        expect(await terms()).toEqual(["Allie"]);
        db.run("UPDATE events SET source_deleted_observed_at = datetime('now') WHERE id = ?", [id]);
        expect(await terms()).toBeUndefined();
        db.run("UPDATE events SET source_deleted_observed_at = NULL WHERE id = ?", [id]);
        db.run("UPDATE identities SET contact_id = NULL WHERE platform_id = ?", [numbers[index]]);
        expect(await terms()).toBeUndefined();
        db.run("UPDATE identities SET contact_id = ? WHERE platform_id = ?", [contact, numbers[index]]);
        db.run("UPDATE events SET people = ? WHERE id = ?", [JSON.stringify([peer]), id]);
      }
      for (const name of [OWNER, "Morgan Example"]) {
        db.run("UPDATE contacts SET hidden = 1 WHERE display_name = ?", [name]);
        expect(await terms()).toBeUndefined();
        db.run("UPDATE contacts SET hidden = 0 WHERE display_name = ?", [name]);
      }
      expect(await terms()).toEqual(["Allie"]);
      const third = db.run("INSERT INTO contacts (display_name, hidden) VALUES ('ALLIE', 1)").lastInsertRowid;
      try {
        expect(await terms()).toBeUndefined();
        db.run("UPDATE contacts SET hidden = 0 WHERE id = ?", [third]);
        expect(await terms()).toEqual(["Allie"]);
      } finally {
        db.run("DELETE FROM contacts WHERE id = ?", [third]);
      }
    });

    test("prefers recent distinct short spellings and omits names and identifiers", async () => {
      const numbers = linkPhones("+447700900784", "+447700900785");
      for (const terms of [
        ["Old", "Ash", "Beech", "Cedar", "Juniper", "Maple", "Basil"],
        ["BASIL", "R&D", "O’Connor", OWNER, "Morgan Example", "one two three four", "A12", "abc@example.com", "example.com", "A--B"],
      ]) {
        const id = await recording(90, numbers[0]);
        await runJob(id, scribeLines([["a", 1, terms.map((_, i) => `word${i}`).join(" ")]]));
        for (const [i, term] of terms.entries()) await change(id, `word${i}`, term);
      }
      expect((await getTranscript(await recording(90, numbers[1]))).correctedTerms).toEqual([
        "O’Connor", "R&D", "BASIL", "Maple", "Juniper", "Cedar", "Beech", "Ash",
      ]);
    });
  });

  test("regeneration follows the chosen version, including an empty list, and falls back for legacy settings", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const second = await requestWithTerms(eventId, []);
    const scribe = fakeScribe(() => Response.json(LEVELLED_VERSION));
    await runTranscribeJob(db, second, new AbortController().signal, { fetch: scribe.fetch });
    finishJobs(eventId);
    expect(scribe.sent[0]?.fields.keyterms).toBeUndefined();
    expect((await getTranscript(eventId)).estimate.keyterms).toEqual([OWNER, CALLER]);
    expect((await (await choose(eventId, second, firstId)).json()).estimate).toMatchObject({ credits: 29, keyterms: [] });
    expect((await (await choose(eventId, firstId, second)).json()).estimate).toMatchObject({ credits: 35, keyterms: [OWNER, CALLER] });
    for (const settings of [{}, { keyterms: ["bad\u0000term"] }]) {
      db.run("UPDATE call_transcripts SET settings = ? WHERE id = ?", [JSON.stringify(settings), firstId]);
      expect((await getTranscript(eventId)).estimate.keyterms).toEqual([OWNER, CALLER]);
    }
  });

  test("only visible names survive on hidden or source-deleted calls, but hiding self alone keeps custom terms", async () => {
    const id = await recording();
    const runId = await requestWithTerms(id, [OWNER, "Juniper", CALLER]);
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch });
    finishJobs(id);
    try {
      db.run("UPDATE contacts SET hidden = 1 WHERE display_name = ?", [OWNER]);
      expect((await getTranscript(id)).estimate.keyterms).toEqual(["Juniper", CALLER]);
      db.run("UPDATE contacts SET hidden = 0 WHERE display_name = ?", [OWNER]);
      db.run("UPDATE contacts SET hidden = 1 WHERE display_name = ?", [CALLER]);
      expect((await getTranscript(id)).estimate.keyterms).toEqual([OWNER]);
    } finally {
      db.run("UPDATE contacts SET hidden = 0 WHERE display_name IN (?, ?)", [OWNER, CALLER]);
    }
    expect((await getTranscript(id)).estimate.keyterms).toEqual([OWNER, "Juniper", CALLER]);
    db.run("UPDATE events SET source_deleted_observed_at = timestamp WHERE id = ?", [id]);
    expect((await getTranscript(id)).estimate.keyterms).toEqual([OWNER, CALLER]);
  });

  test("compares corrected words at their original time and restores edits when switching back", async () => {
    const { eventId, firstId } = await transcribedOnce("07700900793");
    const { run, estimate } = await getTranscript(eventId);
    const request = { runId: firstId, revision: run.revision, correction: { find: "Thursday", replace: "next week", matches: [0] } };
    const edited = await (await patchSpeakers(eventId, request)).json();
    expect(edited.run.words).toBe(run.words + 1);
    expect(edited.estimate.keyterms).toEqual(estimate.keyterms);
    const corrected = content(eventId);
    expect(corrected).toContain(OWNER + ": The agent can do next week");
    const { runId } = await runJob(eventId, FIRST_VERSION);
    const comparison = await (await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${runId}`)).json();
    expect(comparison.carriedNames).toEqual([]);
    expect(comparison.stretches).toHaveLength(1);
    expect(comparison.stretches[0]).toMatchObject({ start: 30, changed: 3 });
    expect(comparison.stretches[0].current[0].parts).toContainEqual({ text: "next week", changed: true });
    expect((await choose(eventId, runId, firstId)).status).toBe(200);
    expect(content(eventId)).toContain("Thursday");
    expect((await patchSpeakers(eventId, request)).status).toBe(409);
    expect((await (await choose(eventId, firstId, runId)).json()).run.correctionCount).toBe(1);
    expect(content(eventId)).toBe(corrected);
  });

  test("compares a corrected call with an identical two-speaker transcript and restores the edits on switch-back", async () => {
    const eventId = await recording(90);
    const { runId: auto } = await runJob(eventId, FIRST_VERSION);
    const { revision } = (await getTranscript(eventId)).run;
    const request = { runId: auto, revision, previous: {}, edit: { from: 0, through: 0, target: { name: "Menu" } } };
    expect((await patchSpeakers(eventId, request)).status).toBe(200);
    const corrected = content(eventId);
    const capped = await requestRun(eventId, false, undefined, 2);
    await runTranscribeJob(db, capped, new AbortController().signal, { fetch: fakeScribe(() => Response.json(FIRST_VERSION)).fetch });
    finishJobs(eventId);
    const comparison = await (await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${capped}`)).json();
    expect(comparison.current).toMatchObject({ speakerLimit: null, speakerCount: 3 });
    expect(comparison.other).toMatchObject({ speakerLimit: 2, speakerCount: 2 });
    expect(comparison.stretches[0].changed).toBe(0);
    expect(comparison.stretches[0].current[0].speaker).toBe("Menu");
    expect(comparison.stretches[0].other[0].speaker).toBe("Speaker 1");
    expect(comparison.carriedNames).toEqual([]);
    expect((await choose(eventId, capped, auto)).status).toBe(200);
    expect((await patchSpeakers(eventId, request)).status).toBe(409);
    expect(content(eventId)).not.toContain("Menu:");
    expect((await choose(eventId, auto, capped)).status).toBe(200);
    expect(content(eventId)).toBe(corrected);
  });

  test("a wordless Pixel recording stays playable and untranscribed until a quoted first run", async () => {
    const { bytes, file } = sample(new Date(2026, 2, 13, 12, 15, 55));
    // Blank the display strings without changing packet lengths or word timings.
    for (const text of ["Garden", "plans.", "Plant", "rosemary."]) {
      const offset = bytes.indexOf(text);
      bytes.fill(32, offset, offset + text.length);
    }
    const path = join(dir, file);
    writeFileSync(path, bytes);
    expect((await importPixelRecording(db, path)).eventsAdded).toBe(1);
    expect((await importPixelRecording(db, path)).eventsAdded).toBe(0);
    const { id } = db.prepare("SELECT id FROM events WHERE source = 'pixel-recorder' ORDER BY id DESC LIMIT 1").get() as { id: number };
    const audio = await app.request(`/api/call-recordings/${id}/audio`);
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(bytes);
    expect(content(id)).toBeNull();
    expect(await getTranscript(id)).toMatchObject({
      run: null, newVersion: null, saved: [], unavailable: null, estimate: { credits: 4, keyterms: [] },
    });
    expect((await postTranscribe(id, "wrong")).status).toBe(409);
    expect(jobsFor(id)).toHaveLength(0);

    const first = await runJob(id, scribeLines([["a", 1, "Plant basil"]]));
    expect((await getTranscript(id)).run).toMatchObject({ id: first.runId, status: "done" });
    expect((await patchSpeakers(id, {
      runId: first.runId, previous: {}, edit: { from: 0, through: 0, target: { name: "New person" } },
    })).status).toBe(400);
    expect((await patchSpeakers(id, {
      runId: first.runId, correction: { find: "basil", replace: "mint", matches: [0] },
    })).status).toBe(400);
    const indexed = () => !!db.prepare("SELECT 1 FROM events_fts WHERE rowid = ? AND events_fts MATCH 'basil'").get(id);
    expect(indexed()).toBe(true);
    const second = await runJob(id, scribeLines([["a", 1, "Plant mint"]]));
    expect(indexed()).toBe(true);
    expect((await choose(id, second.runId, first.runId)).status).toBe(200);
    expect(indexed()).toBe(false);
    expect(content(id)).toContain("Plant mint");
    expect((await getTranscript(id)).saved.map((run: { id: number }) => run.id)).toEqual([first.runId]);
  });

  test("Pixel versions preserve Google, omit call hints, and switch search and names locally", async () => {
    const { bytes, file } = sample(new Date(2026, 2, 12, 12, 15, 55));
    const path = join(dir, file);
    writeFileSync(path, bytes);
    await importPixelRecording(db, path);
    const { id } = db.prepare("SELECT id FROM events WHERE source = 'pixel-recorder' ORDER BY id DESC LIMIT 1").get() as { id: number };
    const indexed = (term: string) => !!db.prepare("SELECT 1 FROM events_fts WHERE rowid = ? AND events_fts MATCH ?").get(id, term);
    const initial = await getTranscript(id);
    const google = initial.run.id;
    expect(initial.run).toMatchObject({ engine: "Google Recorder", speakers: [], words: 4 });
    expect(initial.run.turns[1]).toMatchObject({ start: 6, speaker: "", text: "Plant rosemary." });
    expect(initial.estimate.keyterms).toEqual([]);
    expect((await postTranscribe(id, initial.estimate.quote, false, undefined, undefined, 2)).status).toBe(400);
    expect((await postTranscribe(id, "wrong")).status).toBe(409);
    expect(jobsFor(id)).toHaveLength(0);
    const original = content(id);
    const runId = await requestRun(id);
    const scribe = fakeScribe(() => Response.json(scribeLines([["a", 1, "Garden design"], ["b", 6, "Plant basil"]])));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(id);
    expect(scribe.sent).toHaveLength(1);
    expect(scribe.sent[0]?.fields.diarize).toEqual(["true"]);
    expect(scribe.sent[0]?.fields.num_speakers).toBeUndefined();
    expect(scribe.sent[0]?.fields.language_code).toBeUndefined();
    expect(scribe.sent[0]?.fields.keyterms).toBeUndefined();
    expect(indexed("rosemary")).toBe(true);
    expect(indexed("basil")).toBe(false);
    const comparison = await (await app.request(`/api/call-recordings/${id}/transcript/compare?with=${runId}`)).json();
    expect(comparison.current.speakerCount).toBe(0);
    expect(comparison.other.speakerCount).toBe(2);
    expect(comparison.stretches.length).toBeGreaterThan(0);
    expect((await choose(id, runId, google)).status).toBe(200);
    const named = await app.request(`/api/call-recordings/${id}/transcript`, {
      method: "PATCH", headers: JSON_HEADERS,
      body: JSON.stringify({ names: { a: "Alice" }, previous: {}, runId }),
    });
    expect(named.status).toBe(200);
    expect((await getTranscript(id)).saved[0].id).toBe(google);
    expect(indexed("Alice")).toBe(true);
    expect(indexed("basil")).toBe(true);
    expect(indexed("rosemary")).toBe(false);
    expect((await choose(id, google, runId)).status).toBe(200);
    expect(content(id)).toBe(original);
    expect(indexed("rosemary")).toBe(true);
    expect(indexed("basil")).toBe(false);
    expect((await choose(id, runId, google)).status).toBe(200);
    expect(indexed("Alice")).toBe(true);
    expect(scribe.sent).toHaveLength(1);

    // Pixel recordings always keep even a brief third voice.
    const next = await runJob(id, scribeSegments([["a", 25], ["b", 25], ["c", 1]]));
    expect((await choose(id, runId, runId)).status).toBe(200);
    expect((await getTranscript(id)).saved.map((run: { id: number }) => run.id)).toEqual([next.runId, google]);
    expect((await choose(id, next.runId, runId)).status).toBe(200);
    expect((await getTranscript(id)).run.speakers).toHaveLength(3);
    expect((await choose(id, google, next.runId)).status).toBe(200);
    expect(content(id)).toBe(original);
  });

  function textChanges(eventId: number): number {
    return (db.prepare("SELECT COUNT(*) AS n FROM event_text_changes WHERE event_id = ?").get(eventId) as { n: number }).n;
  }

  test("is made beside the current transcript, which stays the card's, the event's text and search's until chosen", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const before = content(eventId);
    const runId = await requestRun(eventId);
    expect(runs(eventId).map((row) => [row.id, row.status, row.is_current])).toEqual([[firstId, "done", 1], [runId, "sending", 0]]);
    const sending = await getTranscript(eventId);
    expect(sending.run).toMatchObject({ id: firstId, status: "done" });
    expect(sending.run.turns[0].speaker).toBe(OWNER);
    expect(sending.newVersion).toMatchObject({ id: runId, status: "sending", turns: null });
    // A second press while it is being made is refused.
    expect((await postTranscribe(eventId, sending.estimate.quote)).status).toBe(409);

    const scribe = fakeScribe(() => Response.json(LEVELLED_VERSION));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(eventId);
    expect(content(eventId)).toBe(before);
    const ready = await getTranscript(eventId);
    expect(ready.run.id).toBe(firstId);
    expect(ready.newVersion).toMatchObject({ id: runId, status: "done", words: ready.run.words + 10, turns: null });
    expect(ready.previous).toBeNull();
  });

  test("compares only where the versions differ, with the current one's names", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const { runId } = await runJob(eventId, LEVELLED_VERSION);
    const res = await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${runId}`);
    expect(res.status).toBe(200);
    const comparison = await res.json();
    expect(comparison.current).toMatchObject({ id: firstId, speakerCount: 2 });
    expect(comparison.other).toMatchObject({ id: runId, speakerCount: 2 });
    expect(comparison.stretches).toHaveLength(1);
    const [stretch] = comparison.stretches;
    // To the end of the last word said in it.
    expect(stretch).toMatchObject({ start: 30, end: 48, changed: 10, from: expect.stringMatching(/^\d\d:\d\d:30$/) });
    expect(stretch.current).toEqual([{ speaker: OWNER, parts: [{ text: "The agent can do Thursday after six.", changed: false }] }]);
    expect(stretch.other).toEqual([
      { speaker: "Speaker 1", parts: [{ text: "The agent can do Thursday after six.", changed: false }] },
      { speaker: "Speaker 2", parts: [{ text: "Six is fine, but can we make it half past?", changed: true }] },
    ]);

    expect((await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${firstId}`)).status).toBe(404);
    expect((await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=nope`)).status).toBe(404);
  });

  test("choosing a version rewrites the event's text for search and embeddings, and the replaced one can be chosen again", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const first = content(eventId);
    const { runId } = await runJob(eventId, LEVELLED_VERSION);
    const changesBefore = textChanges(eventId);
    db.prepare("DELETE FROM event_text_changes WHERE event_id = ?").run(eventId);

    const res = await choose(eventId, runId, firstId);
    expect(res.status).toBe(200);
    const chosen = await res.json();
    expect(chosen.run).toMatchObject({ id: runId, status: "done" });
    expect(chosen.newVersion).toBeNull();
    expect(chosen.previous).toMatchObject({ id: firstId, status: "done" });
    expect(content(eventId)).toContain("Speaker 2: Six is fine, but can we make it half past?");
    // Names belong to the run they were given on.
    expect(content(eventId)).not.toContain(OWNER);
    expect(textChanges(eventId)).toBe(1);
    const found = (db.prepare("SELECT rowid FROM events_fts WHERE events_fts MATCH '\"half past\"'").all() as { rowid: number }[]).map((row) => row.rowid);
    expect(found).toContain(eventId);
    expect(changesBefore).toBeGreaterThan(0);

    // A choice made from a stale view is refused.
    expect((await choose(eventId, firstId, firstId)).status).toBe(409);
    const back = await choose(eventId, firstId, runId);
    expect(back.status).toBe(200);
    expect(content(eventId)).toBe(first);
    expect((await back.json()).previous).toMatchObject({ id: runId });
    expect(runs(eventId).filter((row) => row.is_current === 1).map((row) => row.id)).toEqual([firstId]);
  });

  test("keeping the current one settles the offer, and the version declined is kept but not offered as previous", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const before = content(eventId);
    const { runId } = await runJob(eventId, LEVELLED_VERSION);
    const kept = await choose(eventId, firstId, firstId);
    expect(kept.status).toBe(200);
    expect(await kept.json()).toMatchObject({ run: { id: firstId }, newVersion: null, previous: null });
    expect(runs(eventId).find((row) => row.id === runId)?.status).toBe("done");
    expect(content(eventId)).toBe(before);
  });

  test("a new version's late answer, saved by a job that stopped before finishing it, waits to be compared on the next look", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const before = content(eventId);
    const { runId } = await runJob(eventId, null, () => new Response("upstream gone", { status: 503 }));
    const quote = await quoteFor(eventId);
    // The answer is saved while this press's balance is read, so a version confirmed before it is not started over it.
    balanceSpy?.mockRestore();
    balanceSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(LEVELLED_VERSION), runId);
      return Response.json({ character_count: 0, character_limit: 100_000 });
    }) as unknown as typeof fetch);
    const refused = await postTranscribe(eventId, quote, true);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("A new version is waiting to be compared");
    expect(runs(eventId)).toHaveLength(2);
    expect((await getTranscript(eventId))).toMatchObject({ run: { id: firstId, status: "done" }, newVersion: { id: runId, status: "done" } });
    expect(content(eventId)).toBe(before);
  });

  test("a failed new version leaves the transcript alone, says why, and can be dismissed", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const before = content(eventId);
    const runId = await requestWithTerms(eventId, ["Juniper"]);
    const scribe = fakeScribe(() => new Response("upstream gone", { status: 503 }));
    const result = await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch });
    finishJobs(eventId);
    expect(result).toEqual({ status: "interrupted" });
    const failed = await getTranscript(eventId);
    expect(failed).toMatchObject({ possiblyCharged: true, run: { id: firstId, status: "done" }, newVersion: { id: runId, status: "interrupted", canRetry: true } });
    expect(failed.newVersion.error).toContain("may have charged");
    expect(failed.estimate.keyterms).toEqual(["Juniper"]);
    expect(content(eventId)).toBe(before);
    expect((await choose(eventId, runId, firstId)).status).toBe(404);
    expect(await (await choose(eventId, firstId, firstId)).json()).toMatchObject({ newVersion: null, estimate: { keyterms: [OWNER, CALLER] } });
    expect((await submitTerms(eventId, "", { ...failed.estimate, acceptPossibleCharge: true })).status).toBe(409);
  });

  test("a version is not chosen over text that something else wrote", async () => {
    const { eventId, firstId } = await transcribedOnce();
    const { runId } = await runJob(eventId, LEVELLED_VERSION);
    db.prepare("UPDATE events SET content = 'edited elsewhere' WHERE id = ?").run(eventId);
    const res = await choose(eventId, runId, firstId);
    expect(res.status).toBe(409);
    expect(content(eventId)).toBe("edited elsewhere");
    expect(runs(eventId).find((row) => row.is_current === 1)?.id).toBe(firstId);
  });

  test("a version whose job could not be queued is removed without making an earlier failed version current", async () => {
    const { eventId, firstId } = await transcribedOnce();
    await runJob(eventId, null, () => Response.json({ detail: { status: "invalid_request" } }, { status: 400 }));
    enqueueJob({ kind: "transcribe", source: "call-recordings", payload: { runId: -1 }, dedupeKey: `transcribe:${eventId}`, maxAttempts: 1 });
    expect((await postTranscribe(eventId, await quoteFor(eventId))).status).toBe(409);
    finishJobs(eventId, "cancelled");
    expect(runs(eventId).map((row) => [row.status, row.is_current])).toEqual([["done", 1], ["failed", 0]]);
    expect(currentRun(db, eventId)?.id).toBe(firstId);
  });
});

describe("guards around versions", () => {
  async function transcribedWith(response: unknown) {
    const eventId = await recording(90);
    const runId = await requestRun(eventId);
    await runTranscribeJob(db, runId, new AbortController().signal, { fetch: fakeScribe(() => Response.json(response)).fetch });
    finishJobs(eventId);
    return { eventId, runId };
  }

  async function newVersion(eventId: number, response: unknown): Promise<number> {
    const runId = await requestRun(eventId);
    await runTranscribeJob(db, runId, new AbortController().signal, { fetch: fakeScribe(() => Response.json(response)).fetch });
    finishJobs(eventId);
    return runId;
  }

  /** Chooses as a card showing `newVersion` would; by default, the new version offered now. */
  async function choose(eventId: number, runId: number, currentRunId: number, newVersion?: { id: number; status: string } | null) {
    const shown = (await getTranscript(eventId)).newVersion;
    const seen = newVersion === undefined ? shown && { id: shown.id, status: shown.status } : newVersion;
    return app.request(`/api/call-recordings/${eventId}/transcript/current`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ runId, currentRunId, newVersion: seen }),
    });
  }

  test("a confirmation made before another version was tried is refused, so a possible charge is never skipped", async () => {
    const { eventId, runId } = await transcribedWith(FIRST_VERSION);
    const staleQuote = await quoteFor(eventId);
    const staleLatest = latestRunId(db, eventId);
    // Another window tries a version that stops while sending.
    const other = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ? WHERE id = ?").run(new Date().toISOString(), other);
    finishJobs(eventId, "failed");
    expect((await postTranscribe(eventId, staleQuote, true)).status).toBe(409);
    // A request whose checks passed before that run started is refused under the write lock.
    const recordingRow = readRecordingEvent(db, eventId);
    if (!recordingRow) throw new Error("no recording");
    expect(() => startRun(db, recordingRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId, runStatus: "done", latestId: staleLatest, acceptedCharge: true })).toThrow(RunChanged);
    expect(runs(eventId)).toHaveLength(2);
  });

  test("names saved from a view of another version are refused, since its speaker ids mean other people", async () => {
    const { eventId, runId } = await transcribedWith(FIRST_VERSION);
    const second = await newVersion(eventId, LEVELLED_VERSION);
    expect((await choose(eventId, second, runId)).status).toBe(200);
    const stale = await app.request(`/api/call-recordings/${eventId}/transcript`, {
      method: "PATCH",
      headers: JSON_HEADERS,
      body: JSON.stringify({ names: { speaker_0: OWNER }, previous: {}, runId }),
    });
    expect(stale.status).toBe(409);
    expect(runs(eventId).find((row) => row.id === second)?.speaker_names).toBeNull();
    const missing = await app.request(`/api/call-recordings/${eventId}/transcript`, {
      method: "PATCH",
      headers: JSON_HEADERS,
      body: JSON.stringify({ names: { speaker_0: OWNER }, previous: {} }),
    });
    expect(missing.status).toBe(400);
  });

  test("the previous version is the one the choice replaced, not one never chosen", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const b = await newVersion(eventId, LEVELLED_VERSION);
    expect((await choose(eventId, a, a)).status).toBe(200);
    const c = await newVersion(eventId, FIRST_VERSION);
    expect((await getTranscript(eventId)).newVersion.id).toBe(c);
    const chosen = await (await choose(eventId, c, a)).json();
    expect(chosen.previous.id).toBe(a);
    expect(b).not.toBe(a);
  });

  test("a version being made can be neither hidden by a switch back nor charged for again unconfirmed", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const b = await newVersion(eventId, LEVELLED_VERSION);
    expect((await choose(eventId, b, a)).status).toBe(200);
    const c = await requestRun(eventId);
    expect((await choose(eventId, a, b)).status).toBe(409);
    expect((await choose(eventId, b, b)).status).toBe(409);
    expect((await getTranscript(eventId)).newVersion).toMatchObject({ id: c, status: "sending" });
    // Its job is gone after it was sent: the next look settles it, so the quote asks about a possible charge.
    db.prepare("UPDATE call_transcripts SET sent_at = ? WHERE id = ?").run(new Date().toISOString(), c);
    finishJobs(eventId, "failed");
    const after = await getTranscript(eventId);
    expect(after.possiblyCharged).toBe(true);
    expect(after.newVersion).toMatchObject({ id: c, status: "interrupted" });
    expect((await postTranscribe(eventId, after.estimate.quote)).status).toBe(409);
  });

  test("another version is refused while a finished one waits to be compared", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const b = await newVersion(eventId, LEVELLED_VERSION);
    expect((await postTranscribe(eventId, await quoteFor(eventId))).status).toBe(409);
    expect(runs(eventId).map((row) => row.id)).toEqual([a, b]);
    expect((await getTranscript(eventId)).newVersion).toMatchObject({ id: b, status: "done" });
  });

  test("a choice from a card that did not show the newest version is refused, so it stays offered", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const b = await newVersion(eventId, LEVELLED_VERSION);
    expect((await choose(eventId, b, a)).status).toBe(200);
    // A card opened "Compare with previous" with no new version; another made one since.
    const c = await newVersion(eventId, FIRST_VERSION);
    expect((await choose(eventId, a, b, null)).status).toBe(409);
    expect((await choose(eventId, b, b, null)).status).toBe(409);
    expect((await getTranscript(eventId)).newVersion).toMatchObject({ id: c, status: "done" });
    expect((await choose(eventId, b, b)).status).toBe(200);
    expect((await getTranscript(eventId)).newVersion).toBeNull();
  });

  test("a dismissed failure whose response arrives after all is offered again", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const c = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), c);
    finishJobs(eventId, "failed");
    expect((await choose(eventId, a, a)).status).toBe(200);
    expect((await getTranscript(eventId)).newVersion).toBeNull();
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(LEVELLED_VERSION), c);
    finishRun(db, c);
    expect((await getTranscript(eventId)).newVersion).toMatchObject({ id: c, status: "done" });
  });

  test("a run settled as possibly charged while a request was checked is not started unconfirmed", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const c = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET sent_at = ? WHERE id = ?").run(new Date().toISOString(), c);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted' WHERE id = ?").run(c);
    finishJobs(eventId, "failed");
    const recordingRow = readRecordingEvent(db, eventId);
    if (!recordingRow) throw new Error("no recording");
    expect(() => startRun(db, recordingRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId: a, runStatus: "done", latestId: c, acceptedCharge: false })).toThrow(RunChanged);
    expect(runs(eventId)).toHaveLength(2);
  });

  test("a version whose current text was changed elsewhere is neither started nor sent", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const recordingRow = readRecordingEvent(db, eventId);
    if (!recordingRow) throw new Error("no recording");
    const c = await requestRun(eventId);
    db.prepare("UPDATE events SET content = 'Edited elsewhere.' WHERE id = ?").run(eventId);
    const scribe = fakeScribe(() => Response.json(LEVELLED_VERSION));
    expect(await runTranscribeJob(db, c, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    expect(scribe.sent).toHaveLength(0);
    finishJobs(eventId);
    expect(() => startRun(db, recordingRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId: a, runStatus: "done", latestId: c, acceptedCharge: true })).toThrow(RunChanged);
  });

  test("dismissing a failure that has since finished is refused, so the finished version stays offered", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const c = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), c);
    finishJobs(eventId, "failed");
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(LEVELLED_VERSION), c);
    finishRun(db, c);
    expect((await choose(eventId, a, a, { id: c, status: "interrupted" })).status).toBe(409);
    expect((await getTranscript(eventId)).newVersion).toMatchObject({ id: c, status: "done" });
  });

  test("a late response to a retired attempt leaves it retired, and a retry confirmed before it is refused", async () => {
    const eventId = await recording(90);
    const a = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), a);
    finishJobs(eventId, "failed");
    const recordingRow = readRecordingEvent(db, eventId);
    if (!recordingRow) throw new Error("no recording");
    // A retry confirmed while A was interrupted, refused once A has finished after all.
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(FIRST_VERSION), a);
    finishRun(db, a);
    expect(currentRun(db, eventId)).toMatchObject({ id: a, status: "done" });
    expect(() => startRun(db, recordingRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId: a, runStatus: "interrupted", latestId: a, acceptedCharge: true })).toThrow(RunChanged);

    // A retired attempt that answers late is left as it was; an unsent retry rolls back to it, and it finishes then.
    const other = await recording(90);
    const first = await requestRun(other);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), first);
    finishJobs(other, "failed");
    const otherRow = readRecordingEvent(db, other);
    if (!otherRow) throw new Error("no recording");
    const retry = startRun(db, otherRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId: first, runStatus: "interrupted", latestId: first, acceptedCharge: true });
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(FIRST_VERSION), first);
    finishRun(db, first);
    expect(runs(other).find((row) => row.id === first)?.status).toBe("interrupted");
    discardUnsentRun(db, retry);
    expect(currentRun(db, other)).toMatchObject({ id: first, status: "done" });
    expect(content(other)).toContain("Speaker 1:");
  });

  test("an answer saved by the job after the request settled runs refuses the retry or version, and is not hidden", async () => {
    const eventId = await recording(90);
    const a = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), a);
    finishJobs(eventId, "failed");
    const recordingRow = readRecordingEvent(db, eventId);
    if (!recordingRow) throw new Error("no recording");
    // Saved, not yet finished, between the request's settling and its start.
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(FIRST_VERSION), a);
    expect(() => startRun(db, recordingRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId: a, runStatus: "interrupted", latestId: a, acceptedCharge: true })).toThrow(RunChanged);
    finishRun(db, a);
    expect(runs(eventId).map((row) => [row.id, row.status, row.is_current])).toEqual([[a, "done", 1]]);

    // The same for an interrupted new version beside it.
    const b = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), b);
    finishJobs(eventId, "failed");
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(LEVELLED_VERSION), b);
    expect(() => startRun(db, recordingRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId: a, runStatus: "done", latestId: b, acceptedCharge: true })).toThrow(RunChanged);
    finishRun(db, b);
    expect((await getTranscript(eventId)).newVersion).toMatchObject({ id: b, status: "done" });
  });

  test("a confirmation made while the transcript was missing is refused once it has arrived", async () => {
    const eventId = await recording(90);
    const a = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), a);
    finishJobs(eventId, "failed");
    const b = await requestRun(eventId, true);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), b);
    finishJobs(eventId, "failed");
    const staleQuote = await quoteFor(eventId);
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(FIRST_VERSION), b);
    finishRun(db, b);
    expect(currentRun(db, eventId)).toMatchObject({ id: b, status: "done" });
    expect((await postTranscribe(eventId, staleQuote, true)).status).toBe(409);
    expect(runs(eventId)).toHaveLength(2);
  });

  test("a version answered while the retry after it waited is offered once that retry is rolled back", async () => {
    const { eventId, runId: a } = await transcribedWith(FIRST_VERSION);
    const b = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), b);
    finishJobs(eventId, "failed");
    const recordingRow = readRecordingEvent(db, eventId);
    if (!recordingRow) throw new Error("no recording");
    const c = startRun(db, recordingRow, "sha", scribeSettings([]), { audio: "original" }, 35, { runId: a, runStatus: "done", latestId: b, acceptedCharge: true });
    db.prepare("UPDATE call_transcripts SET response = ? WHERE id = ?").run(JSON.stringify(LEVELLED_VERSION), b);
    finishRun(db, b);
    expect(runs(eventId).find((row) => row.id === b)?.status).toBe("interrupted");
    discardUnsentRun(db, c);
    expect((await getTranscript(eventId)).newVersion).toMatchObject({ id: b, status: "done" });
  });

  test("an unreadable late answer to a retired attempt leaves it saying it may have been charged", async () => {
    const eventId = await recording(90);
    const a = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), a);
    finishJobs(eventId, "failed");
    await requestRun(eventId, true);
    db.prepare("UPDATE call_transcripts SET response = '{}' WHERE id = ?").run(a);
    finishRun(db, a);
    expect(runs(eventId).find((row) => row.id === a)?.status).toBe("interrupted");
    expect((await getTranscript(eventId)).possiblyCharged).toBe(true);
  });

  test("a version retired before its unreadable answer is read still says it may have been charged", async () => {
    const { eventId } = await transcribedWith(FIRST_VERSION);
    const b = await requestRun(eventId);
    db.prepare("UPDATE call_transcripts SET status = 'interrupted', sent_at = ?, error = 'stopped' WHERE id = ?").run(new Date().toISOString(), b);
    finishJobs(eventId, "failed");
    // A later attempt retired B; its failure is not written, here or if it lands after the check.
    db.prepare("UPDATE call_transcripts SET response = '{}' WHERE id = ?").run(b);
    db.prepare("INSERT INTO call_transcripts (event_id, audio_sha256, engine, settings, status, credits_estimate, requested_at, is_current) VALUES (?, 'sha', 'elevenlabs/scribe_v3', '{}', 'failed', 35, ?, 0)").run(eventId, new Date().toISOString());
    finishRun(db, b);
    expect(runs(eventId).find((row) => row.id === b)?.status).toBe("interrupted");
    expect((await getTranscript(eventId)).possiblyCharged).toBe(true);
  });

  test("no version is offered for sale once the event's text is no longer the transcript's", async () => {
    const { eventId } = await transcribedWith(FIRST_VERSION);
    db.prepare("UPDATE events SET content = 'Edited elsewhere.' WHERE id = ?").run(eventId);
    const transcript = await getTranscript(eventId);
    expect(transcript.unavailable).toBe("The recording's text has changed since it was transcribed");
    expect((await postTranscribe(eventId, transcript.estimate.quote)).status).toBe(409);
  });

  test("one changed word still shows, a stretch plays to the end of its last word, and untimed words cannot exhaust memory", async () => {
    const approve = scribeLines([["speaker_0", 10, "We approve the transfer today."]]);
    const reject = scribeLines([["speaker_0", 10, "We reject the transfer today."]]);
    const [stretch, ...rest] = compareTranscripts(labelledWords(approve), labelledWords(reject));
    expect(rest).toEqual([]);
    expect(stretch?.changed).toBe(2);

    const atBoundary = scribeLines([["speaker_0", 1, "hello"], ["speaker_0", 30, "one two three"]]);
    const [late] = compareTranscripts(labelledWords(scribeLines([["speaker_0", 1, "hello"]])), labelledWords(atBoundary));
    expect(late?.start).toBe(30);
    expect(late?.end).toBeGreaterThan(30.85);

    const untimed = (word: string) => ({ language_code: "en", text: "", words: Array.from({ length: 4_000 }, (_, i) => ({ text: `${word}${i % 50}`, type: "word", speaker_id: "speaker_0" })) });
    const started = performance.now();
    expect(compareTranscripts(labelledWords(untimed("a")), labelledWords(untimed("b")))).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("levelling the volume", () => {
  /** A fake ffmpeg that writes a marker WAV and records what it was given. */
  function fakeLevel() {
    const calls: string[] = [];
    const level: NonNullable<AudioTools["level"]> = async (input, output) => {
      calls.push(input);
      writeFileSync(output, wav(2, 20_000));
    };
    return { calls, level };
  }

  test("checks only the selected original and needs no balance or submission", async () => {
    const eventId = await recording();
    const check = async () => (await app.request(`/api/call-recordings/${eventId}/levelling`)).json();
    expect(await check()).toBe(false);
    expect((await app.request("/api/call-recordings/invalid/levelling")).status).toBe(404);
    const ffmpegPath = join(dir, "ffmpeg");
    setAudioToolsOverride({ ...tools(9000, fakeLevel().level), ffmpegPath });
    expect(await check()).toBe(false);
    const pcm = new Int16Array(8000 * 5);
    for (let i = 8000; i < pcm.length; i++) {
      pcm[i] = (i < 24000 ? 90 : 15000) * Math.sin(i / 8);
    }
    writeFileSync(join(dir, "sample.raw"), pcm);
    writeFileSync(ffmpegPath, `#!/bin/sh
while [ "$1" != "-i" ] && [ "$#" -gt 0 ]; do shift; done
test -f "$2" || exit 1
cat "$(dirname "$0")/sample.raw"
`, { mode: 0o755 });
    expect(await check()).toBe(true);
    expect(balanceSpy).not.toHaveBeenCalled();
    expect(runs(eventId)).toEqual([]);
  });

  test("is offered only where ffmpeg is installed, and refused without it", async () => {
    const eventId = await recording(90);
    expect((await getTranscript(eventId)).levellingUnavailable).toBe(FFMPEG_MISSING);
    const refused = await postTranscribe(eventId, await quoteFor(eventId), false, "levelled");
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe(FFMPEG_MISSING);
    expect((await postTranscribe(eventId, await quoteFor(eventId), false, "louder")).status).toBe(400);
    expect((await postTranscribe(eventId, await quoteFor(eventId), false, null)).status).toBe(400);
    expect(runs(eventId)).toEqual([]);
    setAudioToolsOverride(tools(9_000, fakeLevel().level));
    expect((await getTranscript(eventId)).levellingUnavailable).toBeNull();
  });

  test("levels the decoded audio after the silence check and sends that, recording what was done", async () => {
    const leveller = fakeLevel();
    const flacInputs: string[] = [];
    const base = tools(9_000, leveller.level);
    setAudioToolsOverride({ ...base, toFlac: async (input, output, signal) => { flacInputs.push(input); await base.toFlac(input, output, signal); } });
    const eventId = await recording(90);
    const runId = await requestRun(eventId, false, "levelled");
    expect(JSON.parse(runs(eventId)[0]?.preparation ?? "")).toEqual({ audio: "levelled", filter: LEVELLING_FILTER });
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(eventId);
    expect(leveller.calls.map((path) => path.split("/").at(-1))).toEqual(["audio.wav"]);
    expect(flacInputs.map((path) => path.split("/").at(-1))).toEqual(["levelled.wav"]);
    expect(scribe.sent).toHaveLength(1);
    expect((await getTranscript(eventId)).run).toMatchObject({ status: "done", preparation: "levelled" });

    // The original audio is sent as before, and said so.
    const plain = await recording(90);
    const plainRun = await requestRun(plain);
    expect(JSON.parse(runs(plain)[0]?.preparation ?? "")).toEqual({ audio: "original" });
    await runTranscribeJob(db, plainRun, new AbortController().signal, { fetch: fakeScribe(() => Response.json(SCRIBE_RESPONSE)).fetch });
    finishJobs(plain);
    expect(leveller.calls).toHaveLength(1);
    expect((await getTranscript(plain)).run.preparation).toBe("original");
  });

  test("a silent recording is refused before levelling could lift its noise", async () => {
    const leveller = fakeLevel();
    setAudioToolsOverride(tools(2, leveller.level));
    const eventId = await recording(60);
    const runId = await requestRun(eventId, false, "levelled");
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(leveller.calls).toEqual([]);
    expect(scribe.sent).toEqual([]);
    expect(runs(eventId)[0]?.error).toBe(SILENT_ERROR);
  });

  test("nothing is sent when ffmpeg went away, or the settings changed, after it was asked for", async () => {
    setAudioToolsOverride(tools(9_000, fakeLevel().level));
    const eventId = await recording(90);
    const runId = await requestRun(eventId, false, "levelled");
    setAudioToolsOverride(tools(9_000));
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(runs(eventId)[0]).toMatchObject({ status: "failed", sent_at: null, error: `${FFMPEG_MISSING}; nothing was sent` });

    setAudioToolsOverride(tools(9_000, fakeLevel().level));
    const again = await requestRun(eventId, false, "levelled");
    db.prepare("UPDATE call_transcripts SET preparation = ? WHERE id = ?").run(JSON.stringify({ audio: "levelled", filter: "dynaudnorm=f=500" }), again);
    expect(await runTranscribeJob(db, again, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "failed" });
    finishJobs(eventId);
    expect(runs(eventId)[1]?.error).toBe("The levelling settings have changed since this was asked for; nothing was sent");
    expect(scribe.sent).toEqual([]);
  });

  const ffmpeg = Bun.which("ffmpeg");
  test.skipIf(!ffmpeg)("the real filter lifts the quiet half of a call and leaves a 16-bit mono WAV", async () => {
    // Two seconds of a quiet 300 Hz tone, then two loud, at 8 kHz as narrowband AMR decodes.
    const rate = 8_000;
    const samples = rate * 4;
    const input = new Uint8Array(44 + samples * 2);
    const view = new DataView(input.buffer);
    const text = (at: number, value: string) => input.set(new TextEncoder().encode(value), at);
    text(0, "RIFF");
    view.setUint32(4, 36 + samples * 2, true);
    text(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, "data");
    view.setUint32(40, samples * 2, true);
    for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 300 * i) / rate) * (i < samples / 2 ? 600 : 16_000)), true);
    const inputPath = join(dir, "in.wav");
    const outputPath = join(dir, "out.wav");
    writeFileSync(inputPath, input);
    await ffmpegLeveller(ffmpeg as string)(inputPath, outputPath, new AbortController().signal);

    const output = new Uint8Array(readFileSync(outputPath));
    const out = new DataView(output.buffer);
    expect(out.getUint16(22, true)).toBe(1);
    expect(out.getUint16(34, true)).toBe(16);
    let at = 12;
    while (new TextDecoder().decode(output.subarray(at, at + 4)) !== "data") at += 8 + out.getUint32(at + 4, true);
    const data = at + 8;
    const peak = (from: number, to: number) => {
      let max = 0;
      for (let i = from; i < to; i++) max = Math.max(max, Math.abs(out.getInt16(data + i * 2, true)));
      return max;
    };
    // The middle of each half, away from where the filter crosses over.
    const quiet = peak(rate / 2, rate);
    const loud = peak(rate * 3, rate * 3.5);
    expect(quiet).toBeGreaterThan(600 * 4);
    expect(loud).toBeGreaterThan(quiet);
  });
});

describe("carrying names to a new version", () => {
  async function versions() {
    const eventId = await recording(90);
    const first = await requestRun(eventId);
    await runTranscribeJob(db, first, new AbortController().signal, { fetch: fakeScribe(() => Response.json(FIRST_VERSION)).fetch });
    finishJobs(eventId);
    const named = await app.request(`/api/call-recordings/${eventId}/transcript`, {
      method: "PATCH",
      headers: JSON_HEADERS,
      body: JSON.stringify({ names: { speaker_0: OWNER, speaker_1: CALLER }, previous: {}, runId: first }),
    });
    expect(named.status).toBe(200);
    const second = await requestRun(eventId);
    await runTranscribeJob(db, second, new AbortController().signal, { fetch: fakeScribe(() => Response.json(LEVELLED_VERSION)).fetch });
    finishJobs(eventId);
    return { eventId, first, second };
  }

  async function choose(eventId: number, body: object) {
    const shown = (await getTranscript(eventId)).newVersion;
    const newVersion = shown && { id: shown.id, status: shown.status };
    return app.request(`/api/call-recordings/${eventId}/transcript/current`, { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ newVersion, ...body }) });
  }

  test("comparison reads corrected words, refuses stale name transfer and restores corrections only on their version", async () => {
    const { eventId, first, second } = await versions();
    const namesFrom = { speaker_0: OWNER, speaker_1: CALLER };
    const revision = (await getTranscript(eventId)).run.revision;
    expect((await patchSpeakers(eventId, {
      runId: first, previous: namesFrom, revision, edit: { from: 2, through: 2, target: { id: "speaker_1" } },
    })).status).toBe(200);
    const corrected = content(eventId);
    const comparison = await (await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${second}`)).json();
    expect(comparison.current.speakerCount).toBe(2);
    expect(comparison.carriedNames).toEqual([]);
    expect(comparison.stretches[0].current[0].speaker).toBe(CALLER);
    expect((await choose(eventId, { runId: second, currentRunId: first, names: { speaker_0: OWNER }, namesFrom })).status).toBe(409);
    expect((await choose(eventId, { runId: second, currentRunId: first })).status).toBe(200);
    expect(content(eventId)).toContain("Speaker 1: The agent");
    expect((await choose(eventId, { runId: first, currentRunId: second })).status).toBe(200);
    expect(content(eventId)).toBe(corrected);
  });

  test("the comparison suggests them, and the choice keeps those sent with it", async () => {
    const { eventId, first, second } = await versions();
    const comparison = await (await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${second}`)).json();
    // Speaker 2's words in the new version mostly fall where the first heard nobody: three that line up are too few to name them.
    expect(comparison.carriedNames).toEqual([{ speakerId: "speaker_0", label: "Speaker 1", name: OWNER }]);
    const namesFrom = { speaker_0: OWNER, speaker_1: CALLER };
    const res = await choose(eventId, { runId: second, currentRunId: first, names: { speaker_0: OWNER }, namesFrom });
    expect(res.status).toBe(200);
    expect(content(eventId)).toContain(`${OWNER}: The agent can do Thursday after six.`);
    expect(content(eventId)).toContain("Speaker 2: Six is fine, but can we make it half past?");
    expect(JSON.parse(runs(eventId).find((row) => row.id === second)?.speaker_names ?? "{}")).toEqual({ speaker_0: OWNER });
    // Once named, the version suggests nothing more.
    const back = await choose(eventId, { runId: first, currentRunId: second });
    expect(back.status).toBe(200);
    expect((await (await app.request(`/api/call-recordings/${eventId}/transcript/compare?with=${second}`)).json()).carriedNames).toEqual([]);
  });

  test("names for speakers the version lacks, names it cannot store, or a version named meanwhile are refused, changing nothing", async () => {
    const { eventId, first, second } = await versions();
    const before = content(eventId);
    const namesFrom = { speaker_0: OWNER, speaker_1: CALLER };
    expect((await choose(eventId, { runId: second, currentRunId: first, names: { speaker_9: OWNER }, namesFrom })).status).toBe(400);
    expect((await choose(eventId, { runId: second, currentRunId: first, names: { speaker_0: "Sam: Example" }, namesFrom })).status).toBe(400);
    // Suggested from names corrected in another window since: the correction is not undone.
    expect((await choose(eventId, { runId: second, currentRunId: first, names: { speaker_0: OWNER }, namesFrom: { speaker_0: "Old Name", speaker_1: CALLER } })).status).toBe(409);
    db.prepare("UPDATE call_transcripts SET speaker_names = ? WHERE id = ?").run(JSON.stringify({ speaker_0: "Sam Example" }), second);
    expect((await choose(eventId, { runId: second, currentRunId: first, names: { speaker_0: OWNER }, namesFrom })).status).toBe(409);
    expect(content(eventId)).toBe(before);
    expect(currentRun(db, eventId)?.id).toBe(first);
  });
});

describe("choosing a model", () => {
  async function made(engine: unknown, preparation?: "levelled") {
    const eventId = await recording(90);
    const res = await postTranscribe(eventId, await quoteFor(eventId), false, preparation, engine);
    expect(res.status).toBe(202);
    const job = jobsFor(eventId).find((row) => row.status === "queued");
    if (!job) throw new Error("no queued job");
    getAppStateDb().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(job.id);
    const runId = (JSON.parse(job.payload) as { runId: number }).runId;
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    expect(await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch })).toEqual({ status: "done" });
    finishJobs(eventId);
    return { eventId, runId, scribe };
  }

  test("sends the model asked for, and says a transcript made with one that is not the default was made with older inputs", async () => {
    const { eventId, scribe } = await made("elevenlabs/scribe_v2");
    expect(scribe.sent[0]?.fields.model_id).toEqual(["scribe_v2"]);
    expect((await getTranscript(eventId)).run).toMatchObject({ engine: "elevenlabs/scribe_v2", olderInputs: "model" });

    const unknown = await recording(90);
    for (const engine of ["elevenlabs/scribe_v9", "scribe_v2", "other/scribe_v2", 3, null]) {
      expect((await postTranscribe(unknown, await quoteFor(unknown), false, undefined, engine)).status).toBe(400);
    }
    expect(runs(unknown)).toEqual([]);
  });

  test("a levelled transcript made with settings since changed was made with older inputs", async () => {
    setAudioToolsOverride(tools(9_000, async (_input, output) => writeFileSync(output, wav(2, 20_000))));
    const { eventId, runId } = await made(undefined, "levelled");
    expect((await getTranscript(eventId)).run.olderInputs).toBeNull();
    db.prepare("UPDATE call_transcripts SET preparation = ? WHERE id = ?").run(JSON.stringify({ audio: "levelled", filter: "dynaudnorm=f=500" }), runId);
    expect((await getTranscript(eventId)).run.olderInputs).toBe("levelling");
  });
});

test("a visible recording participant suggests a list, independently of Scribe defaults", async () => {
  const first = await recording(90, "private");
  const second = await recording(90, "private");
  const person = db.prepare("INSERT INTO contacts (display_name) VALUES ('Rowan') RETURNING id").get() as { id: number };
  const link = async (id: number, enabled: boolean) => {
    const res = await app.request(`/api/recordings/${id}/contacts`, {
      method: "PUT", headers: JSON_HEADERS,
      body: JSON.stringify({ previous: enabled ? [] : [person.id], contacts: enabled ? [person.id] : [] }),
    });
    expect(res.status).toBe(200);
  };
  let listId: number | undefined;
  const path = (id: number) => `/api/transcription/vocabulary?recording=${id}`;
  const read = async (id: number) => (await app.request(path(id))).json();
  const create = () => app.request(path(first), { method: "POST", headers: JSON_HEADERS,
    body: JSON.stringify({ action: "create", title: "Local label", terms: ["Calendula"], contactId: person.id }) });
  try {
    expect((await create()).status).toBe(409);
    await link(first, true);
    expect((await create()).status).toBe(200);
    listId = (await read(first)).lists[0].id;
    expect((await read(first)).lists[0].suggested).toBe(true);
    expect((await read(second)).lists[0].suggested).toBe(false);
    await link(second, true);
    expect((await read(second)).lists[0].suggested).toBe(true);
    expect((await getTranscript(second)).estimate.keyterms).toEqual([OWNER]);
    await link(second, false);
    expect((await read(second)).lists[0].suggested).toBe(false);
    const { bytes, file } = sample(new Date(2026, 3, 10, 14, 15, 55));
    const source = join(dir, file);
    writeFileSync(source, bytes);
    await importPixelRecording(db, source);
    const pixel = db.query<{ id: number }, []>("SELECT id FROM events WHERE source = 'pixel-recorder' ORDER BY id DESC LIMIT 1").get()!.id;
    await link(pixel, true);
    const suggested = (await read(pixel)).lists[0];
    expect(suggested.suggested).toBe(true);
    expect((await getTranscript(pixel)).estimate.keyterms).toEqual([]);
    const runId = await requestWithTerms(pixel, suggested.terms);
    const scribe = fakeScribe(() => Response.json(SCRIBE_RESPONSE));
    await runTranscribeJob(db, runId, new AbortController().signal, { fetch: scribe.fetch });
    const fields = scribe.sent[0]!.fields;
    expect(fields.keyterms).toEqual(["Calendula"]);
    expect(fields.num_speakers).toBeUndefined();
    expect(JSON.stringify(fields)).not.toMatch(/Local label|Rowan/);
    finishJobs(pixel);
    const current = await getTranscript(pixel);
    expect(current.estimate.keyterms).toEqual([]);
    const chosen = await app.request(`/api/call-recordings/${pixel}/transcript/current`, {
      method: "PUT", headers: JSON_HEADERS,
      body: JSON.stringify({ runId, currentRunId: current.run.id, newVersion: { id: runId, status: "done" } }),
    });
    expect((await chosen.json()).estimate.keyterms).toEqual(["Calendula"]);

    db.run("UPDATE contacts SET hidden = 1 WHERE id = ?", [person.id]);
    expect((await getTranscript(pixel)).estimate.keyterms).toEqual([]);
    expect(await read(first)).toEqual({ lists: [], contacts: [] });
    db.run("UPDATE contacts SET is_self = 0 WHERE display_name = ?", [OWNER]);
    db.run("UPDATE contacts SET hidden = 0, is_self = 1 WHERE id = ?", [person.id]);
    expect((await read(first)).lists[0]).toMatchObject({ contactId: null, suggested: false, terms: ["Calendula"] });
    db.run("UPDATE contacts SET is_self = 0 WHERE id = ?", [person.id]);
    expect((await app.request(`/api/contacts/${person.id}`, { method: "DELETE" })).status).toBe(200);
    const detached = (await read(first)).lists[0];
    expect(detached).toEqual({ id: listId, revision: 2, title: "Local label", terms: ["Calendula"], contactId: null, suggested: false });
    const edit = await app.request(path(first), { method: "POST", headers: JSON_HEADERS,
      body: JSON.stringify({ action: "update", id: listId, revision: detached.revision, title: "New label", terms: detached.terms }) });
    expect(edit.status).toBe(200);
  } finally {
    if (listId) getAppStateDb().run("DELETE FROM scribe_vocabulary WHERE id = ?", [listId]);
    db.run("DELETE FROM contacts WHERE id = ?", [person.id]);
    db.run("UPDATE contacts SET is_self = 1 WHERE display_name = ?", [OWNER]);
  }
});
