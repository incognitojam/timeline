import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "../../db/sqlite";
import { wrapDatabase } from "../../db/pool";
import { initDb, type TimelineEvent } from "../../db/schema";
import { batchLinkIdentitiesToContact } from "../../db/identities";
import { createContact } from "../../db/contacts";
import { invalidateHiddenClauseCaches } from "../../db/events";
import { findCallLinks, findCallRecordings, findDayCallLinks } from "./links";
import { zonedInstant } from "./filename";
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

  it("brings a recording that started after midnight onto the call's day without unrelated audio", async () => {
    const id = call("phone", "call:outgoing", "2026-06-02T23:50:00Z", 1_800_000, ["phone:owner", `phone:${ALICE}`]);
    importRecordings(
      recording({ start: "2026-06-03T00:05:00Z", end: "2026-06-03T00:20:00Z" }),
      recording({ id: "Unrelated", start: "2026-06-03T01:05:00Z", end: "2026-06-03T01:20:00Z" }),
    );
    const events = db.prepare("SELECT * FROM events WHERE id = ?").all(id) as TimelineEvent[];
    const day = await findDayCallLinks(wrapDatabase(db), events);
    expect(day.callRecordings[id].map(r => r.source_id)).toEqual(["Call_1"]);
    expect(day.callLinks).toEqual({});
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

  it("matches WhatsApp only to WhatsApp, with most of the audio covered and at least one end aligned", async () => {
    const logged = call("whatsapp", "message:dm:call", "2026-06-02T12:00:00Z", 3600_000, ["phone:owner", `phone:${ALICE}`]);
    const phone = call("phone", "call:outgoing", "2026-06-02T12:30:00Z", 1800_000, ["phone:owner", `phone:${ALICE}`]);
    const wa = { app: "whatsapp", number: null };
    importRecordings(
      recording({ ...wa, id: "Late", start: "2026-06-02T12:30:00Z", end: "2026-06-02T13:00:05Z" }),
      recording({ ...wa, id: "Early", start: "2026-06-02T12:00:04Z", end: "2026-06-02T12:30:00Z" }),
      recording({ ...wa, id: "Middle", start: "2026-06-02T12:02:00Z", end: "2026-06-02T12:50:00Z" }),
      recording({ ...wa, id: "Sliver", start: "2026-06-02T12:59:59Z", end: "2026-06-02T13:00:15Z" }),
      recording({ id: "Phone", number: null, start: "2026-06-02T12:30:00Z", end: "2026-06-02T13:00:05Z" }),
    );
    expect(await links()).toEqual({ Late: [logged], Early: [logged], Middle: [], Sliver: [], Phone: [phone] });
    call("whatsapp", "message:dm:call", "2026-06-02T12:30:00Z", 1800_000, ["phone:owner", `phone:${BOB}`]);
    expect((await links()).Late).toEqual([]);
  });

  it("links a recording without a number to the one call that placed it, while it is the only one", async () => {
    const facebook = call("facebook", "message:call", "2026-06-02T13:00:20+01:00", 600_000, ["facebook:alice", "facebook:owner"]);
    importRecordings(recording({ app: "gmeet", number: null }));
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

  // Back-to-back calls with one number, as the call log stores them: the second
  // dialled or ringing 19 s after the first ended, each recording starting a few
  // seconds after its call did.
  describe.each([
    ["a redial straight after hanging up", "call:outgoing", "call:outgoing"],
    ["a dropped call they call back", "call:outgoing", "call:incoming"],
    ["a dropped call called back", "call:incoming", "call:outgoing"],
  ])("back-to-back calls: %s", (_, firstType, secondType) => {
    const people = (type: string) => (type === "call:incoming" ? [`phone:${ALICE}`, "phone:owner"] : ["phone:owner", `phone:${ALICE}`]);
    const firstRecording = recording({ id: "First", start: "2026-06-02T20:40:03+01:00", end: "2026-06-02T21:51:53+01:00" });
    const secondRecording = recording({ id: "Second", start: "2026-06-02T21:52:15+01:00", end: "2026-06-02T22:22:36+01:00" });
    function calls(): [number, number] {
      return [
        call("phone", firstType, "2026-06-02T20:39:58+01:00", 4_314_000, people(firstType)),
        call("phone", secondType, "2026-06-02T21:52:11+01:00", 1_825_000, people(secondType)),
      ];
    }

    it("links only the first recording's own call", async () => {
      importRecordings(firstRecording);
      const [first] = calls();
      expect(await links()).toEqual({ First: [first] });
    });

    it("links only the second recording's own call", async () => {
      importRecordings(secondRecording);
      const [, second] = calls();
      expect(await links()).toEqual({ Second: [second] });
    });

    it("links each recording to its own call, from either side", async () => {
      importRecordings(firstRecording, secondRecording);
      const [first, second] = calls();
      expect(await links()).toEqual({ First: [first], Second: [second] });
      const ids = Object.fromEntries((db.prepare("SELECT id, source_id FROM events WHERE source = ?").all(EVENT_SOURCE) as { id: number; source_id: string }[]).map((r) => [r.source_id, r.id]));
      const events = db.prepare("SELECT * FROM events WHERE id IN (?, ?) ORDER BY id").all(first, second) as TimelineEvent[];
      const found = await findCallRecordings(wrapDatabase(db), events);
      expect(Object.fromEntries([...found].map(([callId, recordings]) => [callId, recordings.map((r) => r.id)]))).toEqual({ [first]: [ids.First], [second]: [ids.Second] });
    });
  });

  it("still links a call that ended while it rang, before the recorder started, when nothing else explains the recording", async () => {
    importRecordings(recording({ start: "2026-06-02T13:00:40+01:00", end: "2026-06-02T13:00:50+01:00" }));
    const logged = call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 10_000, ["phone:owner", `phone:${ALICE}`]);
    expect(await links()).toEqual({ Call_1: [logged] });
  });

  // Dialled 13:00:00, rang 40 s, talked 10 s: the log ends it at 13:00:10 and the
  // audio runs 13:00:40–13:00:50. Neither call surely is the recording's, so
  // until the call back's own recording arrives, it shows both.
  it.each(["13:00:49.999", "13:00:50.000", "13:00:50.500"])("shows a ringing call and a call back at %s with its recording until the call back's arrives", async (at) => {
    const rang = call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 10_000, ["phone:owner", `phone:${ALICE}`]);
    const next = call("phone", "call:incoming", `2026-06-02T${at}+01:00`, 30_000, [`phone:${ALICE}`, "phone:owner"]);
    importRecordings(recording({ id: "Rang", start: "2026-06-02T13:00:40+01:00", end: "2026-06-02T13:00:50+01:00" }));
    expect(await links()).toEqual({ Rang: [rang, next] });
    importRecordings(recording({ id: "Next", start: "2026-06-02T13:00:55+01:00", end: "2026-06-02T13:01:25+01:00" }));
    expect(await links()).toEqual({ Rang: [rang], Next: [next] });
  });

  it("shows a call logged a few seconds late and the previous call with its recording until the previous call's arrives", async () => {
    const first = call("phone", "call:outgoing", "2026-06-02T12:59:45+01:00", 10_000, ["phone:owner", `phone:${ALICE}`]);
    const late = call("phone", "call:incoming", "2026-06-02T13:00:05+01:00", 4_000, [`phone:${ALICE}`, "phone:owner"]);
    importRecordings(recording({ id: "Late", start: "2026-06-02T13:00:00+01:00", end: "2026-06-02T13:00:04+01:00" }));
    expect(await links()).toEqual({ Late: [first, late] });
    const events = db.prepare("SELECT * FROM events WHERE id IN (?, ?)").all(first, late) as TimelineEvent[];
    expect((await findCallRecordings(wrapDatabase(db), events)).get(late)?.map((r) => r.source_id)).toEqual(["Late"]);
    importRecordings(recording({ id: "First", start: "2026-06-02T12:59:45+01:00", end: "2026-06-02T12:59:55+01:00" }));
    expect(await links()).toEqual({ Late: [late], First: [first] });
    const found = await findCallRecordings(wrapDatabase(db), events);
    expect([first, late].map((id) => found.get(id)?.map((r) => r.source_id))).toEqual([["First"], ["Late"]]);
  });

  it.each([
    [61_000, "keeps"],
    [61_001, "drops"],
  ])("with a call overlapping the recording by %i ms, %s the call back just after it", async (overlapMs, verdict) => {
    // The recording runs 13:00:00–13:02:00; the call it surely recorded overlaps its last overlapMs.
    importRecordings(recording({ start: "2026-06-02T13:00:00+01:00", end: "2026-06-02T13:02:00+01:00" }));
    const end = Date.parse("2026-06-02T13:02:00+01:00");
    const own = call("phone", "call:outgoing", new Date(end - overlapMs).toISOString(), overlapMs, ["phone:owner", `phone:${ALICE}`]);
    const back = call("phone", "call:incoming", "2026-06-02T13:02:20+01:00", 60_000, [`phone:${ALICE}`, "phone:owner"]);
    expect(await links()).toEqual({ Call_1: verdict === "keeps" ? [own, back] : [own] });
  });

  it("never drops a call from another source, whose clock may differ from the phone's", async () => {
    db.prepare("INSERT INTO identities (platform, platform_id) VALUES ('phone', ?), ('facebook', 'alice')").run(ALICE);
    const alice = createContact(db, "Alice");
    batchLinkIdentitiesToContact(db, [{ platform: "phone", platformId: ALICE, contactId: alice }, { platform: "facebook", platformId: "alice", contactId: alice }]);
    importRecordings(recording({}));
    // Facebook's log ends it 5 s before the recording starts, a call log row spans the recording.
    const facebook = call("facebook", "message:call", "2026-06-02T12:50:25+01:00", 600_000, ["facebook:alice", "facebook:owner"]);
    const logged = call("phone", "call:outgoing", "2026-06-02T13:00:05+01:00", 600_000, ["phone:owner", `phone:${ALICE}`]);
    expect(await links()).toEqual({ Call_1: [facebook, logged] });
  });

  it("keeps the call after a recording when the call it surely recorded may be another recording's", async () => {
    // A runs 23:58–00:04 and has two recordings; B starts just after both end.
    importRecordings(
      recording({ id: "R1", start: "2026-06-02T23:58:00Z", end: "2026-06-03T00:04:00Z" }),
      recording({ id: "R2", start: "2026-06-03T00:00:00Z", end: "2026-06-03T00:04:00Z" }),
    );
    const a = call("phone", "call:outgoing", "2026-06-02T23:58:00Z", 360_000, ["phone:owner", `phone:${ALICE}`]);
    const b = call("phone", "call:incoming", "2026-06-03T00:04:05Z", 300_000, [`phone:${ALICE}`, "phone:owner"]);
    // The new day's view is given only R2.
    const r2 = db.prepare("SELECT * FROM events WHERE source_id = 'R2'").all() as TimelineEvent[];
    expect((await findCallLinks(wrapDatabase(db), r2)).get(r2[0]?.id ?? 0)?.map((c) => c.id)).toEqual([a, b]);
    const events = db.prepare("SELECT * FROM events WHERE id = ?").all(b) as TimelineEvent[];
    expect((await findCallRecordings(wrapDatabase(db), events)).get(b)?.map((r) => r.source_id)).toEqual(["R2"]);
  });

  it("never drops a call for a recording that started as the clocks went back, whose start may be an hour out", async () => {
    // Called at the first 01:10 on 25 October (00:10Z); the file name's 01:10 reads as the second (01:10Z).
    const start = zonedInstant({ year: 2026, month: 10, day: 25, hour: 1, minute: 10, second: 0 }, "Europe/London");
    expect(start.toISOString()).toBe("2026-10-25T01:10:00.000Z");
    const own = call("phone", "call:outgoing", "2026-10-25T00:10:00Z", 3_595_000, ["phone:owner", `phone:${ALICE}`]);
    const back = call("phone", "call:incoming", "2026-10-25T01:10:15Z", 300_000, [`phone:${ALICE}`, "phone:owner"]);
    importRecordings(recording({ start: start.toISOString(), end: "2026-10-25T02:09:55Z" }));
    expect(await links()).toEqual({ Call_1: [own, back] });
  });

  it("drops a call only for a call that is sure and on the day view, so a hidden call doesn't change the conversation", async () => {
    importRecordings(recording({ start: "2026-06-02T13:00:00+01:00", end: "2026-06-02T13:10:00+01:00" }));
    db.prepare("INSERT INTO identities (platform, platform_id) VALUES ('phone', ?)").run(BOB);
    const hiddenId = createContact(db, "Bob");
    batchLinkIdentitiesToContact(db, [{ platform: "phone", platformId: BOB, contactId: hiddenId }]);
    db.prepare("UPDATE contacts SET hidden = 1 WHERE id = ?").run(hiddenId);
    invalidateHiddenClauseCaches();
    try {
      // A group call with Alice and hidden Bob spans the recording; Alice calls back just after.
      // Outside any conversation, the call is filed under everyone on it, so the day view hides it.
      const group = call("phone", "call:outgoing", "2026-06-02T12:59:55+01:00", 600_000, ["phone:owner", `phone:${ALICE}`, `phone:${BOB}`]);
      db.prepare("UPDATE events SET conversation_id = NULL WHERE id = ?").run(group);
      const back = call("phone", "call:incoming", "2026-06-02T13:10:19+01:00", 60_000, [`phone:${ALICE}`, "phone:owner"]);
      expect(await links()).toEqual({ Call_1: [back] });
      const events = db.prepare("SELECT * FROM events WHERE id = ?").all(back) as TimelineEvent[];
      expect((await findCallRecordings(wrapDatabase(db), events)).get(back)?.map((r) => r.source_id)).toEqual(["Call_1"]);
      const audio = db.prepare("SELECT * FROM events WHERE source = ?").all(EVENT_SOURCE) as TimelineEvent[];
      const day = await findDayCallLinks(wrapDatabase(db), [...events, ...audio]);
      expect(day.callLinks[audio[0].id].map(c => c.id)).toEqual([back]);
      expect(day.callRecordings).toEqual({});
    } finally {
      invalidateHiddenClauseCaches();
    }
  });

  it("drops the call back even when another person's recording started nearer the call", async () => {
    const own = call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 600_000, ["phone:owner", `phone:${ALICE}`]);
    const back = call("phone", "call:incoming", "2026-06-02T13:10:24+01:00", 60_000, [`phone:${ALICE}`, "phone:owner"]);
    importRecordings(
      recording({ id: "Alice", start: "2026-06-02T13:00:05+01:00", end: "2026-06-02T13:10:05+01:00" }),
      recording({ id: "Bob", number: BOB, start: "2026-06-02T12:59:57+01:00", end: "2026-06-02T13:05:00+01:00" }),
      recording({ id: "Meet", app: "gmeet", number: null, start: "2026-06-02T12:59:58+01:00", end: "2026-06-02T13:01:00+01:00" }),
    );
    const alice = db.prepare("SELECT * FROM events WHERE source_id = 'Alice'").all() as TimelineEvent[];
    expect((await findCallLinks(wrapDatabase(db), alice)).get(alice[0]?.id ?? 0)?.map((c) => c.id)).toEqual([own]);
    void back;
  });

  it("never drops a call for a recording whose file name was read in another time zone, so starts an hour out", async () => {
    // Recorded 13:00–13:59:50 in Paris (12:00Z), imported on a London host as 13:00Z; Alice calls back at 13:00:10Z.
    const own = call("phone", "call:outgoing", "2026-01-10T12:00:00Z", 3_590_000, ["phone:owner", `phone:${ALICE}`]);
    const back = call("phone", "call:incoming", "2026-01-10T13:00:10Z", 300_000, [`phone:${ALICE}`, "phone:owner"]);
    importRecordings(recording({ start: "2026-01-10T13:00:00Z", end: "2026-01-10T13:59:50Z" }));
    expect(await links()).toEqual({ Call_1: [own, back] });
  });

  it("links a recording stored with a time zone this runtime doesn't know, without dropping calls", async () => {
    importRecordings(recording({}), recording({ id: "Next", start: "2026-06-02T13:11:00+01:00", end: "2026-06-02T13:15:00+01:00" }));
    db.prepare("UPDATE events SET raw_data = json_set(raw_data, '$.time_zone', 'Unknown/Zone') WHERE source_id = 'Call_1'").run();
    const own = call("phone", "call:outgoing", "2026-06-02T13:00:05+01:00", 600_000, ["phone:owner", `phone:${ALICE}`]);
    const back = call("phone", "call:incoming", "2026-06-02T13:10:50+01:00", 250_000, [`phone:${ALICE}`, "phone:owner"]);
    expect(await links()).toEqual({ Call_1: [own], Next: [back] });
    importRecordings(recording({ id: "Lone", number: BOB, start: "2026-06-02T14:00:05+01:00", end: "2026-06-02T14:10:05+01:00" }));
    db.prepare("UPDATE events SET raw_data = json_set(raw_data, '$.time_zone', 'Unknown/Zone') WHERE source_id = 'Lone'").run();
    const bob = call("phone", "call:outgoing", "2026-06-02T14:00:00+01:00", 600_000, ["phone:owner", `phone:${BOB}`]);
    const bobBack = call("phone", "call:incoming", "2026-06-02T14:10:20+01:00", 60_000, [`phone:${BOB}`, "phone:owner"]);
    expect((await links()).Lone).toEqual([bob, bobBack]);
  });

  it("leaves a recording without a number unlinked when a second call reaches it, even one during it", async () => {
    // Imported from the one call then near it, which rang before the recorder started.
    const rang = call("phone", "call:outgoing", "2026-06-02T13:00:00+01:00", 10_000, ["phone:owner", `phone:${ALICE}`]);
    importRecordings(recording({ app: "gmeet", number: null, start: "2026-06-02T13:00:40+01:00", end: "2026-06-02T13:00:50+01:00" }));
    expect(await links()).toEqual({ Call_1: [rang] });
    const other = call("discord", "message:dm:call", "2026-06-02T13:00:48+01:00", 60_000, ["discord:bob", "discord:owner"]);
    expect(await links()).toEqual({ Call_1: [] });
    const events = db.prepare("SELECT * FROM events WHERE id = ?").all(other) as TimelineEvent[];
    expect((await findCallRecordings(wrapDatabase(db), events)).size).toBe(0);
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
    importRecordings(recording({ app: "gmeet", number: null }));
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
      recording({ id: "Meet_1", app: "gmeet", number: null, start: "2026-06-02T13:01:00+01:00" }),
    );
    expect(await links()).toEqual({ Cube_1: [logged], Meet_1: [logged] });
  });

  it("finds each call's recordings from the call's side, a long recording that began hours before included", async () => {
    importRecordings(recording({ app: "gmeet", number: null, start: "2026-06-02T00:00:00Z", end: "2026-06-02T22:00:00Z" }));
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
      expect(await findDayCallLinks(wrapDatabase(db), events)).toEqual({ callLinks: {}, callRecordings: {} });
    } finally {
      invalidateHiddenClauseCaches();
    }
  });
});

