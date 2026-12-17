import { expect, test } from "bun:test";
import { getAppStateDb } from "../db/app-state";
import { getDb } from "../db/schema";
import { seed } from "../testing/seed";
import { app } from "./index";

const empty = { tracks: null, startPlace: null, endPlace: null, connectUrl: null };
const request = (id: number | bigint | string) => app.request(`/api/events/${id}/drive-route`);

test("a drive route is private to its current account and times, with only unambiguous local place names", async () => {
  const db = getDb();
  const state = getAppStateDb();
  const start = "2025-01-01T12:00:00Z";
  const end = "2025-01-01T12:15:00Z";
  const id = seed(db, () => {
    db.run(`INSERT INTO places (place_id, name, address, lat, lng) VALUES
      ('drive-start', 'Station', 'Private address', 60, 20.0015),
      ('drive-corner', 'Outside radius', NULL, 60.0008, 20.0015),
      ('drive-end', 'Library', NULL, 60.1, 20.1),
      ('drive-blank', ' ', 'Other address', 60.1, 20.1),
      ('drive-address', 'Private address', 'Private address', 60.1, 20.1),
      ('drive-placeholder', 'Unknown', NULL, 60.1, 20.1)`);
    return db.prepare(`INSERT INTO events (source, source_account, source_id, type, timestamp, end_timestamp, raw_data)
      VALUES ('comma', 'test', 'drive-route', 'drive', ?, ?, '{}')`).run(start, end).lastInsertRowid;
  });
  const load = async () => {
    const response = await request(id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return response.json();
  };
  try {
    const tracks = [[[20, 60], [20.1, 60.1]]];
    state.run(`INSERT INTO comma_drive_routes
      (account, source_id, revision, log_id, device, start_lat, start_lng, end_lat, end_lng, tracks)
      VALUES ('other', 'drive-route', ?, 'test_01--ab', 'aaaaaaaaaaaaaaaa', 60, 20, 60.1, 20.1, ?)`,
      [`${start}|${end}`, JSON.stringify(tracks)]);
    expect(await load()).toEqual(empty);
    state.run("UPDATE comma_drive_routes SET account = 'test' WHERE source_id = 'drive-route'");
    const connectUrl = "https://connect.comma.ai/aaaaaaaaaaaaaaaa/test_01--ab";
    expect(await load()).toEqual({ tracks, startPlace: "Station", endPlace: "Library", connectUrl });
    db.run("INSERT INTO places (place_id, name, lat, lng) VALUES ('drive-extra', 'Shop', 60.1, 20.1002)");
    state.run("UPDATE comma_drive_routes SET tracks = NULL WHERE source_id = 'drive-route'");
    expect(await load()).toEqual({ ...empty, startPlace: "Station", connectUrl });
    state.run("UPDATE comma_drive_routes SET start_lat = NULL WHERE source_id = 'drive-route'");
    expect(await load()).toEqual({ ...empty, connectUrl });
    state.run("UPDATE comma_drive_routes SET log_id = '../bad' WHERE source_id = 'drive-route'");
    expect(await load()).toEqual(empty);
    state.run("UPDATE comma_drive_routes SET log_id = 'ok', device = 'bad/segment' WHERE source_id = 'drive-route'");
    expect(await load()).toEqual(empty);
    state.run("UPDATE comma_drive_routes SET device = 'aaaaaaaaaaaaaaaa' WHERE source_id = 'drive-route'");
    db.prepare("UPDATE events SET end_timestamp = ? WHERE id = ?").run("2025-01-01T12:16:00Z", id);
    expect(await load()).toEqual(empty);
    db.prepare("UPDATE events SET source_deleted_observed_at = datetime('now') WHERE id = ?").run(id);
    expect((await request(id)).status).toBe(404);
  } finally {
    state.run("DELETE FROM comma_drive_routes WHERE source_id = 'drive-route'");
    db.prepare("DELETE FROM events WHERE id = ?").run(id);
    db.run(`DELETE FROM places WHERE place_id IN
      ('drive-start', 'drive-corner', 'drive-end', 'drive-blank', 'drive-address', 'drive-placeholder', 'drive-extra')`);
    db.close();
  }
});

test("the drive route endpoint rejects invalid IDs and unrelated events", async () => {
  const db = getDb();
  const id = db.prepare(`INSERT INTO events (source, source_account, source_id, type, raw_data)
    VALUES ('other', 'test', 'not-drive', 'drive', '{}')`).run().lastInsertRowid;
  try {
    expect((await request(id)).status).toBe(404);
    db.prepare("UPDATE events SET source = 'comma', type = 'other' WHERE id = ?").run(id);
    expect((await request(id)).status).toBe(404);
    db.prepare("UPDATE events SET type = 'drive' WHERE id = ?").run(id);
    expect((await request(`${id}extra`)).status).toBe(404);
    db.prepare("DELETE FROM events WHERE id = ?").run(id);
    expect((await request(id)).status).toBe(404);
  } finally {
    db.close();
  }
});
