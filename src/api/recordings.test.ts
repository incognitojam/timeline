import { expect, test } from "bun:test";
import { getDb } from "../db/schema";
import type { RecordingsPage } from "../shared/recordings";
import { app } from "./index";

test("the library merges calls and Pixel recordings with stable paging and excludes hidden and deleted audio", async () => {
  const db = getDb();
  const marker = "library-test";
  const person = db.run("INSERT INTO contacts (display_name) VALUES ('Robin Example')").lastInsertRowid;
  const insert = db.prepare(`INSERT INTO events(source, source_id, source_account, type, timestamp, title, people, content, raw_data, import_batch)
    VALUES (?, ?, '', 'recording:unknown', '2099-12-31T23:59:00.000Z', ?, ?, ?, ?, ?)`);
  const read = async (params = ""): Promise<RecordingsPage> => {
    const res = await app.request("/api/recordings?" + params);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    return res.json();
  };
  try {
    const deleted = db.transaction(() => {
      for (let n = 0; n < 41; n++) {
        insert.run("call-recordings", marker + n, "Call " + n, "[]", null, '{"app":"phone","playable":true}', marker);
      }
      insert.run("pixel-recorder", marker, "Pixel Recorder", JSON.stringify([`contact:${person}:recording`]),
        "Bluebells " + "x".repeat(100), '{"words":["private"]}', marker);
      return db.query<{ id: number }, [string]>(
        "UPDATE events SET source_deleted_observed_at = timestamp WHERE import_batch = ? AND title = 'Call 39' RETURNING id",
      ).get(marker);
    })();
    db.run(`INSERT INTO call_transcripts(event_id, audio_sha256, engine, settings, status, credits_estimate, requested_at)
      SELECT id, 'test', 'test', '{}', 'sending', 1, timestamp FROM events WHERE import_batch = ? AND title = 'Call 40'`, [marker]);
    const page = await read();
    const pixel = page.recordings[0];
    expect(pixel).toMatchObject({ source: "pixel-recorder", contacts: [{ id: Number(person), name: "Robin Example" }], playable: true, transcribed: true });
    expect(pixel?.title).toHaveLength(90);
    expect(pixel).not.toHaveProperty("raw_data");
    expect(page.recordings[1]).toMatchObject({ title: "Call 40", transcribing: true, app: "phone", playable: true, transcribed: false });
    expect(page.recordings[2]?.title).toBe("Call 38");
    expect(page.nextCursor).toBeTruthy();
    const next = await read("cursor=" + encodeURIComponent(String(page.nextCursor)));
    expect(next.recordings[0]?.title).toBe("Call 0");
    expect(await read("id=" + next.recordings[0]?.id)).toEqual({ recordings: [next.recordings[0]], nextCursor: null });
    const other = insert.run("phone", marker, "Phone call", "[]", null, "{}", marker);
    for (const id of [deleted?.id, other.lastInsertRowid]) {
      expect((await read("id=" + id)).recordings).toEqual([]);
    }
    for (const value of ["", "0", "-1", "2.5", "7x", "1e2", "9007199254740992", "7&id=8"]) {
      expect((await app.request("/api/recordings?id=" + value)).status).toBe(400);
    }
    for (const query of ["q=rObIn", "q=Bluebells", "source=pixel-recorder&status=transcribed"]) {
      expect((await read(query)).recordings[0]?.id).toBe(pixel?.id);
    }
    expect((await read("source=call-recordings&status=missing&q=call%2040")).recordings[0]?.title).toBe("Call 40");
    for (const query of ["q=Robin&source=call-recordings", "q=bluebells&status=missing", "q=%25"]) {
      expect((await read(query)).recordings.some(row => row.id === pixel?.id)).toBe(false);
    }
    expect((await app.request("/api/recordings?source=discord")).status).toBe(400);
    db.run("UPDATE contacts SET hidden = 1 WHERE id = ?", [person]);
    expect((await read()).recordings[0]?.title).toBe("Call 40");
    expect((await read("id=" + pixel?.id)).recordings).toEqual([]);
    expect((await read("q=Bluebells")).recordings.some(row => row.id === pixel?.id)).toBe(false);
    expect((await app.request("/api/recordings?cursor=bad")).status).toBe(400);
  } finally {
    db.run("DELETE FROM call_transcripts WHERE event_id IN (SELECT id FROM events WHERE import_batch = ?)", [marker]);
    db.run("DELETE FROM events WHERE import_batch = ?", [marker]);
    db.run("DELETE FROM contacts WHERE id = ?", [person]);
    db.close();
  }
});
