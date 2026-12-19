import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "../../db/sqlite";
import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { initDb } from "../../db/schema";
import { importCalls, importMms, importSms, processSmsFile } from "./parser";

interface EventRow {
  source_id: string;
  type: string;
  content: string;
  raw_data: string;
}

describe("sms-backup-restore", () => {
  let db: Database;
  let fixtureDir: string;

  beforeEach(async () => {
    db = new Database(":memory:");
    initDb(db);

    fixtureDir = join(tmpdir(), `sms-fixture-${randomUUID()}`);
    await mkdir(fixtureDir, { recursive: true });
  });

  afterEach(async () => {
    db.close();
    await rm(fixtureDir, { recursive: true, force: true });
  });

  async function writeSmsXml(body: string): Promise<string> {
    const path = join(fixtureDir, `sms-${randomUUID()}.xml`);
    await writeFile(path, body);
    return path;
  }

  function getRows(): EventRow[] {
    return db
      .prepare(
        "SELECT source_id, type, content, raw_data FROM events WHERE source = 'phone' ORDER BY source_id"
      )
      .all() as EventRow[];
  }

  it("skips a message with an empty address instead of aborting the batch", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<smses count="2">
  <sms address="+447700900001" date="1700000000000" type="1" body="hello" contact_name="Alice" />
  <sms address="" date="1700000001000" type="1" body="ghost" contact_name="(Unknown)" />
</smses>`;
    const result = await importSms(db, await writeSmsXml(xml), "Owner", { silent: true });
    expect(result).toMatchObject({ imported: 1, unkeyed: 1 });
    expect(getRows().map((row) => row.content)).toEqual(["hello"]);
  });

  it("preserves all imported call fields and skips duplicate and unkeyed calls", async () => {
    const path = join(fixtureDir, "calls-test.xml");
    await writeFile(path, `<calls>
  <call number="07700900123" duration="65" date="1700000000000" type="2" contact_name="Alice &amp; Bob" presentation="1" />
  <call number="+447700900124" duration="0" date="1700000001000" type="3" contact_name="(Unknown)" />
  <call number="" duration="0" date="1700000002000" type="1" contact_name="(Unknown)" />
</calls>`);

    const clock = spyOn(Date, "now").mockReturnValue(1700000010000);
    try {
      expect(await importCalls(db, path, "tester", { silent: true })).toEqual({
        imported: 2,
        identities: 3,
        unkeyed: 1,
      });
      clock.mockReturnValue(1700000020000);
      expect(await importCalls(db, path, "tester", { silent: true })).toEqual({
        imported: 0,
        identities: 3,
        unkeyed: 1,
      });
    } finally {
      clock.mockRestore();
    }

    expect(db.query(`
      SELECT source, source_id, source_account, type, timestamp, duration_ms,
             title, content, people, raw_data, import_batch, conversation_id
      FROM events ORDER BY source_id
    `).all()).toEqual([
      {
        source: "phone",
        source_id: "1700000000000-+447700900123",
        source_account: "tester",
        type: "call:outgoing",
        timestamp: "2023-11-14T22:13:20.000Z",
        duration_ms: 65000,
        title: "Alice & Bob",
        content: "1m 5s",
        people: '["phone:tester","phone:+447700900123"]',
        raw_data: '{"number":"07700900123","duration":"65","date":"1700000000000","type":"2","contact_name":"Alice & Bob","presentation":"1"}',
        import_batch: "sms-backup-restore-calls-tester-1700000010000",
        conversation_id: "+447700900123",
      },
      {
        source: "phone",
        source_id: "1700000001000-+447700900124",
        source_account: "tester",
        type: "call:missed",
        timestamp: "2023-11-14T22:13:21.000Z",
        duration_ms: 0,
        title: "+447700900124",
        content: "No answer",
        people: '["phone:+447700900124","phone:tester"]',
        raw_data: '{"number":"+447700900124","duration":"0","date":"1700000001000","type":"3","contact_name":"(Unknown)"}',
        import_batch: "sms-backup-restore-calls-tester-1700000010000",
        conversation_id: "+447700900124",
      },
    ]);
  });

  describe("conversation_id", () => {
    function getConversationIds(): string[] {
      return (
        db
          .prepare(
            "SELECT conversation_id FROM events WHERE source = 'phone' ORDER BY source_id",
          )
          .all() as { conversation_id: string | null }[]
      ).map((row) => row.conversation_id ?? "(null)");
    }

    it("keys sms on the normalized address, unifying national and international forms", async () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<smses>
  <sms protocol="0" address="07700900123" date="1747000000000" type="1" body="national" toa="null" sc_toa="null" service_center="null" read="1" status="-1" locked="0" date_sent="0" sub_id="-1" readable_date="12 May 2026 00:00:00" contact_name="Alice" />
  <sms protocol="0" address="+447700900123" date="1747000001000" type="2" body="international" toa="null" sc_toa="null" service_center="null" read="1" status="-1" locked="0" date_sent="0" sub_id="-1" readable_date="12 May 2026 00:00:01" contact_name="Alice" />
</smses>`;
      const path = await writeSmsXml(xml);
      await importSms(db, path, "tester", { silent: true });

      expect(getConversationIds()).toEqual(["+447700900123", "+447700900123"]);
    });

    it("keys group MMS on the sorted normalized participant list", async () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<smses>
  <mms address="+15550001111~07700900123" date="1747000005000" msg_box="1" _id="42" contact_name="Alice, Bob" read="1" sub_id="-1" m_type="132" read_status="null">
    <parts>
      <part seq="0" ct="text/plain" name="null" chset="106" cd="null" fn="null" cid="&lt;text_0&gt;" cl="text_0" ctt_s="null" ctt_t="null" text="group hi" />
    </parts>
    <addrs />
  </mms>
</smses>`;
      const path = await writeSmsXml(xml);
      await importMms(db, path, "tester", { silent: true });

      expect(getConversationIds()).toEqual(["+15550001111~+447700900123"]);
    });

    it("keys calls on the normalized number", async () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<calls>
  <call number="07700900123" duration="65" date="1747000006000" type="2" presentation="1" subscription_id="1" readable_date="12 May 2026 00:00:06" contact_name="Alice" />
</calls>`;
      const path = await writeSmsXml(xml);
      await importCalls(db, path, "tester", { silent: true });

      expect(getConversationIds()).toEqual(["+447700900123"]);
    });
  });

  describe("alphanumeric sender SMS", () => {
    it("stores sender ID in people identifier, not empty 'phone:'", async () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<smses>
  <sms protocol="0" address="ExampleSender" date="1747000000000" type="1" body="Example notification" toa="null" sc_toa="null" service_center="null" read="1" status="-1" locked="0" date_sent="0" sub_id="-1" readable_date="12 May 2026 00:00:00" contact_name="(Unknown)" />
</smses>`;
      const path = await writeSmsXml(xml);
      await importSms(db, path, "Owner", { silent: true });

      const row = db
        .prepare(
          "SELECT people, source_id FROM events WHERE source = 'phone' ORDER BY id DESC LIMIT 1"
        )
        .get() as { people: string; source_id: string };

      expect(JSON.parse(row.people)).toEqual([
        "phone:ExampleSender",
        "phone:Owner",
      ]);
      expect(row.source_id).toBe("1747000000000-ExampleSender");
    });
  });

  describe("entity decoding", () => {
    it("decodes entities in SMS body attributes", async () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<smses>
  <sms protocol="0" address="+447700900123" date="1747000000000" type="1" body="Yes, it is &#128578;" toa="null" sc_toa="null" service_center="null" read="1" status="-1" locked="0" date_sent="0" sub_id="-1" readable_date="12 May 2026 00:00:00" contact_name="Alice" />
</smses>`;
      const path = await writeSmsXml(xml);
      await importSms(db, path, "tester", { silent: true });

      const [row] = getRows();
      expect(row.content).toBe("Yes, it is 🙂");
    });

    it("decodes emoji inside MMS <part> text", async () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<smses>
  <mms address="+447700900128" date="1747000005000" msg_box="1" _id="42" contact_name="Frank" read="1" sub_id="-1" m_type="132" read_status="null">
    <parts>
      <part seq="0" ct="text/plain" name="null" chset="106" cd="null" fn="null" cid="&lt;text_0&gt;" cl="text_0" ctt_s="null" ctt_t="null" text="MMS hi &#127881;" />
    </parts>
    <addrs />
  </mms>
</smses>`;
      const path = await writeSmsXml(xml);
      await importMms(db, path, "tester", { silent: true });

      const [row] = getRows();
      expect(row.content).toBe("MMS hi 🎉");
    });
  });

  it("rolls back SMS messages and identities when MMS parsing fails in the same file", async () => {
    const xml = `<smses>
  <sms address="+447700900001" date="1700000000000" type="1" body="hello" contact_name="Alice" />
  <mms address="+447700900002" date="invalid" msg_box="1" contact_name="Bob"></mms>
</smses>`;
    const path = await writeSmsXml(xml);
    await expect(processSmsFile(db, path, "first")).rejects.toThrow(RangeError);
    expect(getRows()).toEqual([]);
    expect(db.query("SELECT platform_id FROM identities WHERE platform = 'phone'").all()).toEqual([]);

    await writeFile(path, xml.replace("invalid", "1700000001000"));
    expect(await processSmsFile(db, path, "second")).toEqual({ eventsAdded: 2, callsAdded: 0 });
    expect(await processSmsFile(db, path, "second")).toEqual({ eventsAdded: 0, callsAdded: 0 });
    expect(db.query("SELECT DISTINCT source_account FROM events").all()).toEqual([{ source_account: "second" }]);
  });

  it("imports the call log the Android companion app writes", async () => {
    // tools/timeline-android's CallLogTest checks the app writes exactly this file.
    const fixture = join(import.meta.dir, "fixtures", "companion-calls.xml");
    expect(await processSmsFile(db, fixture, "tester")).toEqual({ eventsAdded: 4, callsAdded: 4 });
    expect(await processSmsFile(db, fixture, "tester")).toEqual({ eventsAdded: 0, callsAdded: 0 });
    expect(db.query("SELECT source_id, type, title, content FROM events ORDER BY timestamp").all()).toEqual([
      { source_id: "1767261600000-+447700900123", type: "call:outgoing", title: "Alice & Bob", content: "1m 5s" },
      { source_id: "1767265200000-+447700900124", type: "call:incoming", title: 'Zoë "Z" O\'Neil <work>', content: "5m 12s" },
      { source_id: "1767268800000-+447700900125", type: "call:missed", title: "07700900125", content: "No answer" },
      { source_id: "1767272400000-+447700900126", type: "call:type7", title: "Sam", content: "0m 40s" },
    ]);
  });
});
