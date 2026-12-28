import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "../../db/sqlite";
import { initDb } from "../../db/schema";
import { recordingPerson } from "../../shared/recording-contacts";
import { createContact, searchByContact } from "../../db/contacts";
import { getDayContext, getEventContext, getEvents, hiddenContactsOfEvent, searchTimeline, invalidateHiddenClauseCaches } from "../../db/events";
import { batchLinkIdentitiesToContact } from "../../db/identities";
import { wrapDatabase } from "../../db/pool";
import { buildMsgstore, encryptCrypt15 } from "../whatsapp/msgstore-fixture";
import { importMsgstore } from "../whatsapp/parser";
import { findCallLinks } from "./links";
import { readRecordingEvent } from "./transcribe/store";
import { readAmr } from "./amr";
import { parseRecordingName, zonedInstant } from "./filename";
import { callTypeClause } from "./match";
import { isCallEventType } from "./shared/calls";
import { type Converter, EVENT_SOURCE, type ImportOptions, importRecordingFile } from "./parser";
import { readRecording } from "./shared/recording";

let dir: string;
let db: Database;

beforeEach(() => {
  dir = join(tmpdir(), `call-recordings-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  db = new Database(":memory:");
  initDb(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** An AMR-NB file of `seconds` of 12.2 kbit/s frames (header 0x3c, 31 bytes each). */
function amrNb(seconds: number, seed = 0): Uint8Array {
  const frames = seconds * 50;
  const bytes = new Uint8Array(6 + frames * 32).fill(seed);
  bytes.set(new TextEncoder().encode("#!AMR\n"), 0);
  for (let i = 0; i < frames; i++) bytes[6 + i * 32] = 0x3c;
  return bytes;
}

function recordingFile(name: string, seconds = 150, seed = 0): string {
  const path = join(dir, name);
  writeFileSync(path, amrNb(seconds, seed));
  return path;
}

const toWav: Converter = async () => ({ bytes: new TextEncoder().encode("RIFF-audio"), extension: ".wav", mimeType: "audio/wav" });

function options(overrides: Partial<ImportOptions> = {}): ImportOptions {
  return { sourceAccount: "owner", importBatch: "test", timeZone: "Europe/London", convert: toWav, ...overrides };
}

let nextCall = 0;
/** A call event another source imported, with its start, length and people. */
function call(start: string, durationMs: number, people: string[], title: string): number {
  nextCall++;
  return (
    db
      .prepare(
        `INSERT INTO events (source, source_id, source_account, type, timestamp, duration_ms, title, people, raw_data, conversation_id)
         VALUES ('phone', ?, 'owner', 'call:incoming', ?, ?, ?, ?, '{}', ?) RETURNING id`,
      )
      .get(`call-${nextCall}`, start, durationMs, title, JSON.stringify(people), `conv-${nextCall}`) as { id: number }
  ).id;
}

interface Row {
  id: number;
  source_id: string;
  timestamp: string;
  end_timestamp: string;
  duration_ms: number;
  title: string;
  people: string;
  raw_data: string;
}

function rows(): Row[] {
  return db.prepare("SELECT * FROM events WHERE source = ? ORDER BY id").all(EVENT_SOURCE) as Row[];
}

function attachments(eventId: number): { filename: string; mime_type: string; status: string }[] {
  return db.prepare("SELECT filename, mime_type, status FROM attachments WHERE event_id = ? ORDER BY id").all(eventId) as never;
}

describe("Cube file names", () => {
  it("reads the app, the local start and a number, normalised like the call log's", () => {
    expect(parseRecordingName("phone_20260315-181753_07700900123.amr")).toEqual({
      app: "phone",
      recordedAt: "20260315-181753",
      local: { year: 2026, month: 3, day: 15, hour: 18, minute: 17, second: 53 },
      contact: "07700900123",
      number: "+447700900123",
    });
    // Cube writes an international number's + as _.
    expect(parseRecordingName("phone_20260311-115151__447700900123.amr")).toMatchObject({ contact: "_447700900123", number: "+447700900123" });
  });

  it("keeps any other contact text as a hint only, underscores and spaces included, and a missing one as none", () => {
    expect(parseRecordingName("whatsapp_20261109-065019_John Doe.amr")).toMatchObject({ app: "whatsapp", contact: "John Doe", number: null });
    expect(parseRecordingName("gmeet_20260410-224125_Google meeting.amr")).toMatchObject({ app: "gmeet", contact: "Google meeting", number: null });
    expect(parseRecordingName("facebook_20260831-085326_08_53.amr")).toMatchObject({ app: "facebook", contact: "08_53", number: null });
    expect(parseRecordingName("gmeet_20260410-224125_2026-04-10.amr")).toMatchObject({ contact: "2026-04-10", number: null });
    expect(parseRecordingName("phone_20260717-181323.amr")).toMatchObject({ app: "phone", recordedAt: "20260717-181323", contact: null, number: null });
  });

  it("refuses anything else rather than guessing", () => {
    for (const name of [
      "skype_20260315-181753_07700900123.amr",
      "phone_2026-03-15 18-17-53_07700900123.amr",
      "phone_20260315181753_07700900123.amr",
      "phone_20260230-181753_07700900123.amr",
      "phone_20260315-241753_07700900123.amr",
      "phone_20260315-181753_07700900123.m4a",
      "Recording 1.amr",
    ]) {
      expect(parseRecordingName(name)).toBeNull();
    }
  });

  it("reads the time in the phone's zone, across a clock change", () => {
    const local = (month: number, day: number, hour: number) => ({ year: 2026, month, day, hour, minute: 0, second: 0 });
    expect(zonedInstant(local(1, 15, 12), "Europe/London").toISOString()).toBe("2026-01-15T12:00:00.000Z");
    expect(zonedInstant(local(6, 15, 12), "Europe/London").toISOString()).toBe("2026-06-15T11:00:00.000Z");
    expect(zonedInstant(local(3, 29, 3), "Europe/London").toISOString()).toBe("2026-03-29T02:00:00.000Z");
  });
});

describe("AMR length", () => {
  it("counts 20 ms frames of any mode, narrowband or wideband", () => {
    expect(readAmr(amrNb(3))).toEqual({ codec: "AMR-NB", frames: 150, durationMs: 3000 });
    // Wideband: a 23.85 kbit/s frame (type 8, 60 bytes), then a no-data frame.
    const wb = new Uint8Array([...new TextEncoder().encode("#!AMR-WB\n"), 0x44, ...new Uint8Array(60), 0x7c]);
    expect(readAmr(wb)).toEqual({ codec: "AMR-WB", frames: 2, durationMs: 40 });
  });

  it("rejects a file cut off mid-frame, with no frames, or that isn't AMR", () => {
    expect(() => readAmr(amrNb(1).subarray(0, 40))).toThrow("part-way through a frame");
    expect(() => readAmr(new TextEncoder().encode("RIFF...."))).toThrow("not a single-channel AMR file");
    expect(() => readAmr(new TextEncoder().encode("#!AMR\n"))).toThrow("has no frames");
  });
});

describe("call recordings importer", () => {
  it("imports a numbered recording as that number's phone identity, with both copies of its audio", async () => {
    const outcome = await importRecordingFile(db, recordingFile("phone_20260315-181753_07700900123.amr"), options());
    expect(outcome).toMatchObject({ status: "imported", playable: true });
    const [row] = rows();
    expect(row).toMatchObject({
      source_id: "phone_20260315-181753_07700900123.amr",
      timestamp: "2026-03-15T18:17:53.000Z",
      end_timestamp: "2026-03-15T18:20:23.000Z",
      duration_ms: 150_000,
      title: "+447700900123",
      people: JSON.stringify(["phone:+447700900123"]),
    });
    expect(readRecording(row?.raw_data)).toMatchObject({ app: "phone", contact: "07700900123", playable: true });
    expect(attachments(row?.id ?? 0)).toEqual([
      { filename: "phone_20260315-181753_07700900123.amr", mime_type: "audio/amr", status: "stored" },
      { filename: "phone_20260315-181753_07700900123.wav", mime_type: "audio/wav", status: "stored" },
    ]);
    expect(db.prepare("SELECT platform_id FROM identities WHERE platform = 'phone'").all()).toEqual([{ platform_id: "+447700900123" }]);
  });

  it("imports audio once under any name, and leaves different audio under a used name alone", async () => {
    const first = await importRecordingFile(db, recordingFile("phone_20260315-181753_07700900123.amr"), options());
    const again = await importRecordingFile(db, recordingFile("phone_20260315-181753_07700900123.amr"), options());
    const renamed = await importRecordingFile(db, recordingFile("phone_20260717-181323.amr"), options());
    expect(first.status).toBe("imported");
    expect(again).toEqual({ status: "duplicate", eventId: rows()[0]?.id ?? 0 });
    expect(renamed.status).toBe("duplicate");
    const changed = recordingFile("phone_20260315-181753_07700900123.amr", 150, 1);
    await expect(importRecordingFile(db, changed, options())).rejects.toThrow("already holds different audio under this name");
    expect(rows()).toHaveLength(1);
  });

  it("imports a bare phone recording once and links only a unique late call", async () => {
    const path = recordingFile("phone_20261109-065019.amr");
    expect(await importRecordingFile(db, path, options())).toMatchObject({ status: "imported", playable: true });
    const [row] = rows();
    if (!row) throw new Error("Missing recording");
    expect(row).toMatchObject({ title: "Unknown caller", people: "[]" });
    expect(db.query("SELECT * FROM identities").all()).toEqual([]);
    expect(attachments(row.id).map((a) => a.mime_type)).toEqual(["audio/amr", "audio/wav"]);
    expect(readRecordingEvent(db, row.id)).toMatchObject({ people: [], audioSha256: expect.any(String) });
    const links = async () => (await findCallLinks(wrapDatabase(db), rows())).get(row.id)?.map((c) => c.id);
    expect(await links()).toBeUndefined();
    const people = JSON.stringify([recordingPerson(createContact(db, "Casey"))]);
    db.run("UPDATE events SET people = ? WHERE id = ?", [people, row.id]);
    const first = call("2026-11-09T06:50:00.000Z", 180_000, ["phone:owner"], "Alice");
    expect(await links()).toEqual([first]);
    expect(await importRecordingFile(db, path, options())).toEqual({ status: "duplicate", eventId: row.id });
    call("2026-11-09T06:51:00.000Z", 60_000, ["phone:owner"], "Bob");
    expect(await links()).toBeUndefined();
    expect(rows()).toEqual([{ ...row, people }]);
  });

  it("keeps a late hidden caller out of the standalone recording and day links", async () => {
    await importRecordingFile(db, recordingFile("phone_20261109-065019.amr"), options());
    const number = "+447700900456";
    db.prepare("INSERT INTO identities (platform, platform_id) VALUES ('phone', ?)").run(number);
    const contactId = createContact(db, "Bob");
    batchLinkIdentitiesToContact(db, [{ platform: "phone", platformId: number, contactId }]);
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(contactId);
    const id = call("2026-11-09T06:50:00.000Z", 180_000, [`phone:${number}`], "Bob");
    invalidateHiddenClauseCaches();
    try {
      const [row] = rows();
      if (!row) throw new Error("Missing recording");
      expect(row).toMatchObject({ title: "Unknown caller", people: "[]" });
      expect((await findCallLinks(wrapDatabase(db), [row])).size).toBe(0);
      expect((await findCallLinks(wrapDatabase(db), [row], true)).get(row.id)).toMatchObject([{ id }]);
      const read = wrapDatabase(db);
      const linked = createContact(db, "Casey");
      db.run("UPDATE events SET content = 'quartz', people = ? WHERE id = ?", [JSON.stringify([recordingPerson(linked)]), row.id]);
      const visible = async () => [
        (await getDayContext(read, { date: "2026-11-09" }))?.events.some(event => event.id === row.id),
        (await getEvents(read, { source: EVENT_SOURCE })).length > 0,
        (await searchTimeline(read, { query: "quartz" })).length > 0,
        (await searchByContact(read, linked)).length > 0,
      ];
      expect(await visible()).toEqual([false, false, false, false]);
      expect(await searchTimeline(read, { query: "quartz", includeHiddenContacts: true })).toHaveLength(1);
      call("2026-11-09T06:51:00.000Z", 60_000, ["phone:owner"], "Alice");
      await importRecordingFile(db, recordingFile("phone_20261109-065020_Alice.amr", 151), options());
      expect(await visible()).toEqual([false, false, false, false]);
      const { events: context } = await getEventContext(read, { eventId: row.id, excludeHidden: true });
      expect(context.map(event => event.id)).toContain(row.id);
      expect(context.map(event => event.id)).not.toContain(id);
      expect(await hiddenContactsOfEvent(read, row.id)).toEqual([]);
      expect(await hiddenContactsOfEvent(read, id)).toEqual([contactId]);
      expect((await findCallLinks(read, rows(), true)).size).toBe(0);
      db.run("UPDATE contacts SET hidden = 0");
      invalidateHiddenClauseCaches();
      expect(await visible()).toEqual([true, true, true, true]);
      db.run("UPDATE contacts SET hidden = 1");
      invalidateHiddenClauseCaches();
      expect(await visible()).toEqual([false, false, false, false]);
    } finally {
      invalidateHiddenClauseCaches();
    }
  });

  it("imports named and ambiguous phone files without guessing a person", async () => {
    for (const app of ["whatsapp", "gmeet", "facebook"]) {
      expect((await importRecordingFile(db, recordingFile(app + "_20261109-065019.amr"), options())).status).toBe("waiting");
    }
    await importRecordingFile(db, recordingFile("phone_20261109-065019_Alice.amr"), options());
    call("2026-11-09T06:50:00.000Z", 180_000, ["phone:owner"], "Alice");
    await importRecordingFile(db, recordingFile("phone_20261109-065020.amr", 151), options());
    expect(rows()).toContainEqual(expect.objectContaining({ title: "Alice", people: '["phone:owner"]' }));
    call("2026-11-09T06:51:00.000Z", 60_000, ["phone:owner"], "Bob");
    await importRecordingFile(db, recordingFile("phone_20261109-065021_Bob.amr", 152), options());
    expect(rows().filter(row => row.people === "[]").map(row => row.title)).toEqual(["Unknown caller", "Unknown caller"]);
    expect((await findCallLinks(wrapDatabase(db), rows())).size).toBe(0);
  });

  it("waits for a WhatsApp number and protects its hidden contact without hiding an unrelated phone recording", async () => {
    const file = recordingFile("whatsapp_20261109-065019_Alice.amr");
    const chat = "100000000000007@lid";
    const number = "+447700900456";
    const account = { sourceAccount: "+447700900000", importBatch: "test" };
    const backup = buildMsgstore({
      chats: [{ jid: chat }],
      messages: [{ chat, fromMe: false, keyId: "call", timestamp: Date.parse("2026-11-09T06:50:10Z"), callSeconds: 160, text: null }],
    });
    importMsgstore(db, backup, account);
    expect((await importRecordingFile(db, file, options())).status).toBe("waiting");
    importMsgstore(db, buildMsgstore({ chats: [], messages: [], lidMap: { [chat]: number.slice(1) + "@s.whatsapp.net" } }), account);
    const hidden = createContact(db, "Alice");
    batchLinkIdentitiesToContact(db, [{ platform: "phone", platformId: number, contactId: hidden }]);
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(hidden);
    const wa = await importRecordingFile(db, file, options());
    if (wa.status !== "imported") throw new Error("expected a recording");
    await importRecordingFile(db, recordingFile("phone_20261109-065019.amr", 151), options());
    expect(rows().map(row => JSON.parse(row.people))).toEqual([[`phone:${number}`], []]);
    expect(db.query("SELECT event_id FROM hidden_recording_contacts").all()).toEqual([{ event_id: wa.eventId }]);
    importMsgstore(db, buildMsgstore({ chats: [{ jid: chat }], messages: [
      { chat, fromMe: true, keyId: "other", timestamp: Date.parse("2026-11-08T12:00:00Z"), text: "hello" },
    ] }), { ...account, sourceAccount: "+447700900001" });
    expect((await importRecordingFile(db, recordingFile("whatsapp_20261109-065020.amr", 149), options())).status).toBe("waiting");
  });

  it("waits with a recording without a number until exactly one Timeline call overlaps it", async () => {
    const path = recordingFile("gmeet_20261109-065019_John Doe.amr");
    expect(await importRecordingFile(db, path, options())).toEqual({ status: "waiting", reason: "no Timeline call overlaps it yet" });

    const first = call("2026-11-09T06:50:00.000Z", 180_000, ["phone:owner", "phone:+447700900123"], "John Doe");
    const second = call("2026-11-09T06:51:00.000Z", 60_000, ["phone:owner"], "Unknown caller");
    expect(await importRecordingFile(db, path, options())).toEqual({ status: "waiting", reason: "2 Timeline calls overlap it" });
    expect(rows()).toHaveLength(0);

    db.prepare("DELETE FROM events WHERE id = ?").run(second);
    expect((await importRecordingFile(db, path, options())).status).toBe("imported");
    expect(rows()[0]).toMatchObject({ title: "John Doe", people: JSON.stringify(["phone:owner", "phone:+447700900123"]) });
    expect(readRecording(rows()[0]?.raw_data)).toMatchObject({ contact: "John Doe", number: null });
    expect(first).toBeGreaterThan(0);
  });

  it("imports without a playable copy when conversion fails, and says why", async () => {
    const fails: Converter = async () => {
      throw new Error("afconvert is only available on macOS");
    };
    const outcome = await importRecordingFile(db, recordingFile("phone_20260315-181753_07700900123.amr"), options({ convert: fails }));
    expect(outcome).toMatchObject({ status: "imported", playable: false });
    expect(readRecording(rows()[0]?.raw_data)).toMatchObject({ playable: false, unplayable_reason: "afconvert is only available on macOS" });
    expect(attachments(rows()[0]?.id ?? 0).map((a) => a.mime_type)).toEqual(["audio/amr"]);
  });

  it("refuses a file it can't name or read, writing nothing", async () => {
    await expect(importRecordingFile(db, recordingFile("Recording 1.amr"), options())).rejects.toThrow("is not named like a Cube ACR recording");
    const truncated = join(dir, "phone_20260315-181753_07700900123.amr");
    writeFileSync(truncated, amrNb(1).subarray(0, 40));
    await expect(importRecordingFile(db, truncated, options())).rejects.toThrow("part-way through a frame");
    expect(rows()).toHaveLength(0);
  });
});

describe("the cube-acr inbox source", () => {
  it("retries a late-starting WhatsApp recording after the backup supplies its call and identity", async () => {
    const root = join(dir, "inbox");
    mkdirSync(root);
    writeFileSync(join(root, "whatsapp_20261109-065019_John Doe.amr"), amrNb(150));
    writeFileSync(join(root, "phone_20250101-100000.amr"), amrNb(2));
    writeFileSync(join(root, "phone_20250101-110000_Alice.amr"), amrNb(3));
    const chat = "100000000000003@lid";
    const key = Buffer.alloc(32, 1);
    const backup = buildMsgstore({
      chats: [{ jid: chat }], lidMap: { [chat]: "447700900123@s.whatsapp.net" },
      messages: [{ chat, fromMe: true, keyId: "K1", timestamp: Date.parse("2026-11-09T06:15:00Z"), text: null, callSeconds: 2265 }],
    });
    writeFileSync(join(root, "backup.crypt15"), encryptCrypt15(backup.serialize(), key));
    backup.close();
    const resultPath = join(dir, "result.json");
    const script = `
      import { processSource } from ${JSON.stringify(join(import.meta.dir, "../../inbox/process.ts"))};
      import { getAppStateDb } from ${JSON.stringify(join(import.meta.dir, "../../db/app-state.ts"))};
      import { getDb } from ${JSON.stringify(join(import.meta.dir, "../../db/schema.ts"))};
      const source = { type: "local", local: ${JSON.stringify(root)}, parser: "cube-acr", account: "owner", patterns: ["*.amr"] };
      const config = { sources: { calls: source }, inbox_path: ${JSON.stringify(root)}, archive_path: ${JSON.stringify(join(dir, "archive"))} };
      const state = () => ({
        processed: getAppStateDb().query("SELECT count(*) AS n FROM processed_files").get().n,
        logs: getAppStateDb().query("SELECT count(*) AS n FROM sync_log").get().n,
      });
      const first = await processSource(config, "calls", source, {});
      const afterFirst = state();
      const db = getDb();
      const wa = { ...source, parser: "whatsapp-backup", account: "+447700900000", patterns: ["*.crypt15"] };
      const imported = await processSource(config, "whatsapp", wa, {});
      const second = await processSource(config, "calls", source, {});
      const events = db.query("SELECT title, people FROM events WHERE source = 'call-recordings' ORDER BY title").all();
      await Bun.write(${JSON.stringify(resultPath)}, JSON.stringify({ first, afterFirst, imported, second, afterSecond: state(), events }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, WHATSAPP_BACKUP_KEY: key.toString("hex"), TZ: "Europe/London", TIMELINE_DB_PATH: join(dir, "inbox.db") }, stdout: "pipe", stderr: "pipe" });
    const code = await child.exited;
    expect({ code, stderr: await new Response(child.stderr).text() }).toMatchObject({ code: 0 });
    const result = await Bun.file(resultPath).json();
    expect(result.first).toMatchObject({ filesProcessed: 2, filesWaiting: 1, eventsAdded: 2, errors: [] });
    expect(result.afterFirst).toEqual({ processed: 2, logs: 2 });
    expect(result.imported).toMatchObject({ eventsAdded: 1, callsAdded: 1, errors: [] });
    expect(result.second).toMatchObject({ filesProcessed: 1, filesWaiting: 0, eventsAdded: 1, errors: [] });
    expect(result.afterSecond).toEqual({ processed: 4, logs: 4 });
    expect(result.events).toEqual([
      { title: "+447700900123", people: '["phone:+447700900123"]' },
      { title: "Unknown caller", people: "[]" }, { title: "Unknown caller", people: "[]" },
    ]);
    expect(await Bun.file(join(dir, "archive/calls/phone_20250101-100000.amr")).exists()).toBe(true);
    expect(await Bun.file(join(dir, "archive/calls/whatsapp_20261109-065019_John Doe.amr")).exists()).toBe(true);
  });
});

describe("call event types", () => {
  it("agree between the SQL filter and the check on loaded rows", () => {
    const types = ["call:incoming", "call:log", "message:call", "message:dm:call", "message:guild:call", "message", "message:dm", "sms:sent", "recording:incoming", "message:dm:attachment", "callback"];
    db.exec("CREATE TABLE t (type TEXT)");
    for (const type of types) db.prepare("INSERT INTO t VALUES (?)").run(type);
    const matched = (db.prepare(`SELECT type FROM t WHERE ${callTypeClause()}`).all() as { type: string }[]).map((row) => row.type);
    expect(matched).toEqual(types.filter(isCallEventType));
    expect(matched).toEqual(["call:incoming", "call:log", "message:call", "message:dm:call", "message:guild:call"]);
  });
});
