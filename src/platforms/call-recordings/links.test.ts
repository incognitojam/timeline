import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "../../db/sqlite";
import { wrapDatabase } from "../../db/pool";
import { initDb, type TimelineEvent } from "../../db/schema";
import { batchLinkIdentitiesToContact } from "../../db/identities";
import { createContact } from "../../db/contacts";
import { invalidateHiddenClauseCaches } from "../../db/events";
import { findCallLinks, findCallRecordings } from "./links";
import { isCallEventType } from "./shared/calls";
import { EVENT_SOURCE } from "./parser";
import type { StoredRecording } from "./shared/recording";

const ALICE = "+447700900123";
const BOB = "+447700900456";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  initDb(db);
});

afterEach(() => db.close());

interface Recording {
  id: string;
  app: string;
  start: string;
  end: string;
  number: string | null;
}

function recording(overrides: Partial<Recording>): Recording {
  return { id: "Call_1", app: "phone", start: "2026-06-02T13:00:30+01:00", end: "2026-06-02T13:10:30+01:00", number: ALICE, ...overrides };
}

/** Recording events as the importer stores them; one without a number holds the people of the call that placed it. */
function importRecordings(...recordings: Recording[]): void {
  for (const r of recordings) {
    const record: StoredRecording = {
      file: `${r.id}.amr`, app: r.app, recorded_at: "", time_zone: "Europe/London", start_precision_s: 1,
      contact: r.number ?? "Ally", number: r.number, codec: "AMR-NB", playable: false, unplayable_reason: null,
    };
    db.prepare(
      `INSERT INTO events (source, source_id, source_account, type, timestamp, end_timestamp, title, people, raw_data)
       VALUES (?, ?, 'owner', 'recording:unknown', ?, ?, 'caller', ?, ?)`,
    ).run(EVENT_SOURCE, r.id, new Date(r.start).toISOString(), new Date(r.end).toISOString(), JSON.stringify(r.number ? [`phone:${r.number}`] : []), JSON.stringify(record));
  }
}

let nextCall = 0;
/**
 * A call event as its source's importer would store it: start time, duration
 * and participants. The timestamp is stored as given, offset and all.
 */
function call(source: string, type: string, start: string, durationMs: number | null, people: string[], rawData: unknown = {}): number {
  nextCall++;
  const row = db
    .prepare(
      `INSERT INTO events (source, source_id, source_account, type, timestamp, duration_ms, title, people, raw_data, conversation_id)
       VALUES (?, ?, 'owner', ?, ?, ?, 'call', ?, ?, ?) RETURNING id`,
    )
    .get(source, `call-${nextCall}`, type, start, durationMs, JSON.stringify(people), JSON.stringify(rawData), `conv-${nextCall}`) as { id: number };
  return row.id;
}

async function links(): Promise<Record<string, number[]>> {
  const recordings = db.prepare("SELECT * FROM events WHERE source = ? ORDER BY id").all(EVENT_SOURCE) as TimelineEvent[];
  const found = await findCallLinks(wrapDatabase(db), recordings);
  return Object.fromEntries(recordings.map((r) => [r.source_id ?? "", (found.get(r.id) ?? []).map((c) => c.id)]));
}

describe("call recording links", () => {
  it("recognises call events from every source", () => {
    for (const type of ["call:incoming", "call:outgoing", "call:log", "message:call", "message:dm:call", "message:guild:call"]) {
      expect(isCallEventType(type)).toBe(true);
    }
    for (const type of ["message", "message:dm", "sms:sent", "recording:unknown", "message:dm:attachment"]) {
      expect(isCallEventType(type)).toBe(false);
    }
  });

  it("links the call-log entry for the same number, dialled before the recorder started", async () => {
    importRecordings(recording({}));
    const logged = call("phone", "call:outgoing", "2026-06-02T13:00:05+01:00", 595_000, ["phone:owner", `phone:${ALICE}`]);
    call("phone", "call:outgoing", "2026-06-02T13:00:05+01:00", 595_000, ["phone:owner", `phone:${BOB}`]);
    call("phone", "call:incoming", "2026-06-02T15:00:00+01:00", 60_000, [`phone:${ALICE}`, "phone:owner"]);
    expect(await links()).toEqual({ Call_1: [logged] });
  });

  it("links a call-log row imported after the recording", async () => {
    importRecordings(recording({}));
    expect(await links()).toEqual({ Call_1: [] });
    const logged = call("phone", "call:outgoing", "2026-06-02T13:00:10+01:00", 590_000, ["phone:owner", `phone:${ALICE}`]);
    expect(await links()).toEqual({ Call_1: [logged] });
  });

  it("ignores a call that never connected", async () => {
    importRecordings(recording({}));
    call("phone", "call:missed", "2026-06-02T13:00:00+01:00", 0, [`phone:${ALICE}`, "phone:owner"]);
    expect(await links()).toEqual({ Call_1: [] });
  });

  it("links a short recording to the outgoing call nobody answered, dialled as it started", async () => {
    importRecordings(recording({ start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:00:23+01:00" }));
    const unanswered = call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    // Another unanswered call to her, two minutes later, was not this recording.
    call("phone", "call:outgoing", "2026-06-02T13:02:00+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    expect(await links()).toEqual({ Call_1: [unanswered] });
  });

  it("takes an unanswered call dialled from a second after to eleven seconds before the recording", async () => {
    const at = (time: string) => {
      const start = new Date(`2026-06-02T13:${time}+01:00`);
      return recording({ id: `Call_${time}`, start: start.toISOString(), end: new Date(start.getTime() + 10_000).toISOString() });
    };
    // With one second of start precision: 11 s before and 1 s after match, 12 s before and 2 s after don't.
    importRecordings(at("00:11"), at("01:12"), at("01:59"), at("02:58"));
    const dialled = ["13:00:00", "13:01:00", "13:02:00", "13:03:00"].map((time) =>
      call("phone", "call:outgoing", `2026-06-02T${time}+01:00`, 0, ["phone:owner", `phone:${ALICE}`]),
    );
    expect(await links()).toEqual({ "Call_00:11": [dialled[0]], "Call_01:12": [], "Call_01:59": [dialled[2]], "Call_02:58": [] });
  });

  it("links the redial dialled last before a recording over a nearer one dialled within its start precision", async () => {
    call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    const recorded = call("phone", "call:outgoing", "2026-06-02T13:00:01+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    call("phone", "call:outgoing", "2026-06-02T13:00:03.500+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    importRecordings(recording({ start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:00:05+01:00" }));
    expect(await links()).toEqual({ Call_1: [recorded] });
  });

  it("matches an unanswered call only when the recording's number is the one dialled, and the recording no longer than a minute", async () => {
    importRecordings(
      recording({ id: "Dialler", start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:00:20+01:00" }),
      recording({ id: "Too_long", number: BOB, start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:01:03.500+01:00" }),
    );
    // Logged on Alice's phone: Alice dialled someone else. And a call to Bob just over a minute before his recording ended.
    call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 0, [`phone:${ALICE}`, "phone:+447700900999"]);
    call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 0, ["phone:owner", `phone:${BOB}`]);
    expect(await links()).toEqual({ Dialler: [], Too_long: [] });
  });

  it("never gives a short recording a redial dialled after it ended", async () => {
    importRecordings(
      recording({ id: "First", start: "2026-06-02T13:00:00+01:00", end: "2026-06-02T13:00:00.500+01:00" }),
      recording({ id: "Second", start: "2026-06-02T13:00:04+01:00", end: "2026-06-02T13:00:20+01:00" }),
    );
    const redial = call("phone", "call:outgoing", "2026-06-02T13:00:01+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    expect(await links()).toEqual({ First: [], Second: [redial] });
  });

  it("matches an unanswered call only to the recording's own number, not another of the same contact's", async () => {
    db.prepare("INSERT INTO identities (platform, platform_id) VALUES ('phone', ?), ('phone', ?)").run(ALICE, BOB);
    const contact = createContact(db, "Alice");
    batchLinkIdentitiesToContact(db, [
      { platform: "phone", platformId: ALICE, contactId: contact },
      { platform: "phone", platformId: BOB, contactId: contact },
    ]);
    call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    importRecordings(recording({ number: BOB, start: "2026-06-02T13:00:05+01:00", end: "2026-06-02T13:00:20+01:00" }));
    expect(await links()).toEqual({ Call_1: [] });
  });

  it("prefers an answered call with the caller to an unanswered attempt, as before", async () => {
    call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 0, ["phone:owner", `phone:${ALICE}`]);
    const answered = call("phone", "call:outgoing", "2026-06-02T13:00:10+01:00", 30_000, ["phone:owner", `phone:${ALICE}`]);
    importRecordings(recording({ start: "2026-06-02T13:00:01+01:00", end: "2026-06-02T13:00:03+01:00" }));
    expect(await links()).toEqual({ Call_1: [answered] });
  });

  it("matches an unanswered call only to a short phone recording with the same caller", async () => {
    importRecordings(
      recording({ id: "Other_person", start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:00:20+01:00" }),
      recording({ id: "Long", number: BOB, start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:20:00+01:00" }),
      recording({ id: "WhatsApp", app: "whatsapp", number: BOB, start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:00:20+01:00" }),
      recording({ id: "No_number", number: null, start: "2026-06-02T13:00:03+01:00", end: "2026-06-02T13:00:20+01:00" }),
    );
    call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 0, ["phone:owner", `phone:${BOB}`]);
    expect(await links()).toEqual({ Other_person: [], Long: [], WhatsApp: [], No_number: [] });
  });

  it("links a recording without a number to the one call that placed it, while it is the only one", async () => {
    const facebook = call("facebook", "message:call", "2026-06-02T13:00:20+01:00", 600_000, ["facebook:alice", "facebook:owner"]);
    importRecordings(recording({ app: "whatsapp", number: null }));
    expect(await links()).toEqual({ Call_1: [facebook] });

    // A second overlapping call makes it ambiguous: the recording stays, unlinked.
    call("phone", "call:incoming", "2026-06-02T13:05:00+01:00", 60_000, ["phone:+447700900999", "phone:owner"]);
    expect(await links()).toEqual({ Call_1: [] });
  });

  it("gives each call to the nearest of two back-to-back recordings", async () => {
    importRecordings(
      recording({}),
      recording({ id: "Call_2", start: "2026-06-02T13:11:00+01:00", end: "2026-06-02T13:15:00+01:00" }),
    );
    const first = call("phone", "call:outgoing", "2026-06-02T13:00:05+01:00", 600_000, ["phone:owner", `phone:${ALICE}`]);
    const callback = call("phone", "call:incoming", "2026-06-02T13:10:50+01:00", 250_000, [`phone:${ALICE}`, "phone:owner"]);
    expect(await links()).toEqual({ Call_1: [first], Call_2: [callback] });
  });

  it("leaves a recording whose caller had no call standalone", async () => {
    importRecordings(recording({}));
    call("phone", "call:incoming", "2026-06-02T13:00:05+01:00", 600_000, ["phone:+447700900999", "phone:owner"]);
    expect(await links()).toEqual({ Call_1: [] });
  });

  it("compares instants, not text, when a call is stored with a UTC offset", async () => {
    importRecordings(recording({ start: "2026-06-02T12:05:00+00:00", end: "2026-06-02T12:08:00+00:00" }));
    // Starts at 12:00Z, which sorts after the recording's "12:05…Z" as text.
    const logged = call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 600_000, ["phone:owner", `phone:${ALICE}`]);
    expect(await links()).toEqual({ Call_1: [logged] });
  });

  it("reads Discord's call length and who joined from the call record", async () => {
    // Answered, started 20 minutes before the recording and still running when it began.
    const answered = call("discord", "message:dm:call", "2026-06-02T11:40:00.000Z", null, ["discord:111", "discord:owner"], {
      call: { participants: ["owner", "111"], ended_timestamp: "2026-06-02T12:10:00.000Z" },
    });
    // Missed, right at the recording's start: not a call that was recorded.
    call("discord", "message:dm:call", "2026-06-02T12:00:30.000Z", null, ["discord:111", "discord:owner"], {
      call: { participants: ["111"], ended_timestamp: "2026-06-02T12:01:00.000Z" },
    });
    importRecordings(recording({ app: "whatsapp", number: null }));
    expect(await links()).toEqual({ Call_1: [answered] });
  });

  it("leaves out calls involving a hidden contact", async () => {
    importRecordings(recording({}));
    db.prepare("INSERT INTO identities (platform, platform_id) VALUES ('phone', ?)").run(BOB);
    const hiddenId = createContact(db, "Bob");
    batchLinkIdentitiesToContact(db, [{ platform: "phone", platformId: BOB, contactId: hiddenId }]);
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(hiddenId);
    invalidateHiddenClauseCaches();
    try {
      // A group call with Alice and hidden Bob.
      call("phone", "call:outgoing", "2026-06-02T13:00:05+01:00", 600_000, ["phone:owner", `phone:${ALICE}`, `phone:${BOB}`]);
      expect(await links()).toEqual({ Call_1: [] });
    } finally {
      invalidateHiddenClauseCaches();
    }
  });

  it("leaves out the call that placed a recording when it involves a hidden contact", async () => {
    call("phone", "call:incoming", "2026-06-02T13:00:05+01:00", 600_000, [`phone:${BOB}`, "phone:owner"]);
    importRecordings(recording({ number: null }));
    db.prepare("INSERT INTO identities (platform, platform_id) VALUES ('phone', ?)").run(BOB);
    const hiddenId = createContact(db, "Bob");
    batchLinkIdentitiesToContact(db, [{ platform: "phone", platformId: BOB, contactId: hiddenId }]);
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(hiddenId);
    invalidateHiddenClauseCaches();
    try {
      expect(await links()).toEqual({ Call_1: [] });
    } finally {
      invalidateHiddenClauseCaches();
    }
  });

  it("keeps a recording without a number linked to its call when another recording of that call is nearer", async () => {
    const logged = call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 600_000, ["phone:owner", `phone:${ALICE}`]);
    importRecordings(
      recording({ id: "Cube_1", start: "2026-06-02T13:00:30+01:00" }),
      recording({ id: "WA_1", app: "whatsapp", number: null, start: "2026-06-02T13:01:00+01:00" }),
    );
    expect(await links()).toEqual({ Cube_1: [logged], WA_1: [logged] });
  });

  it("finds each call's recordings from the call's side, a long recording that began hours before included", async () => {
    importRecordings(recording({ app: "whatsapp", number: null, start: "2026-06-02T00:00:00Z", end: "2026-06-02T22:00:00Z" }));
    const facebook = call("facebook", "message:call", "2026-06-02T21:00:00Z", 600_000, ["facebook:alice", "facebook:owner"]);
    const recordingId = (db.prepare("SELECT id FROM events WHERE source = ?").get(EVENT_SOURCE) as { id: number }).id;
    const events = db.prepare("SELECT * FROM events WHERE id = ?").all(facebook) as TimelineEvent[];
    const found = await findCallRecordings(wrapDatabase(db), events);
    expect([...found].map(([callId, recordings]) => [callId, recordings.map((r) => r.id)])).toEqual([[facebook, [recordingId]]]);
  });

  it("finds a hidden contact's recordings for their conversation, which is opened directly", async () => {
    importRecordings(recording({ number: BOB }));
    const logged = call("phone", "call:outgoing", "2026-06-02T13:00:05+01:00", 600_000, ["phone:owner", `phone:${BOB}`]);
    db.prepare("INSERT INTO identities (platform, platform_id) VALUES ('phone', ?)").run(BOB);
    const hiddenId = createContact(db, "Bob");
    batchLinkIdentitiesToContact(db, [{ platform: "phone", platformId: BOB, contactId: hiddenId }]);
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(hiddenId);
    invalidateHiddenClauseCaches();
    try {
      expect(await links()).toEqual({ Call_1: [] });
      const events = db.prepare("SELECT * FROM events WHERE id = ?").all(logged) as TimelineEvent[];
      expect((await findCallRecordings(wrapDatabase(db), events)).get(logged)?.length).toBe(1);
    } finally {
      invalidateHiddenClauseCaches();
    }
  });
});

