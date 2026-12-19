import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../../../db/schema";
import { Database } from "../../../db/sqlite";
import { importTimelineData } from "./parser-timeline";

const visit = {
  startTime: "2026-01-01T12:00:00Z",
  endTime: "2026-01-01T12:05:00Z",
  visit: { topCandidate: { placeId: "example", semanticType: "UNKNOWN", placeLocation: { latLng: "1°, 2°" } } },
};

test("a late malformed segment rolls back the entire Timeline export", async () => {
  using db = new Database(":memory:");
  initDb(db);
  const path = join(await mkdtemp(join(tmpdir(), "google-timeline-")), "Timeline.json");
  const paths = Array(9_999).fill({ timelinePath: [] });
  await Bun.write(path, JSON.stringify({ semanticSegments: [visit, ...paths, { ...visit, startTime: "invalid" }] }));
  await expect(importTimelineData(db, path, "first")).rejects.toThrow(RangeError);
  expect(db.query("SELECT source_account FROM events").all()).toEqual([]);

  await Bun.write(path, JSON.stringify({ semanticSegments: [visit, ...paths, { ...visit, startTime: "2026-01-01T12:03:00Z" }] }));
  expect(await importTimelineData(db, path, "second")).toEqual({ eventsAdded: 2, eventsUpdated: 0 });
  expect(await importTimelineData(db, path, "second")).toEqual({ eventsAdded: 0, eventsUpdated: 0 });
  expect(db.query("SELECT DISTINCT source_account FROM events").all()).toEqual([{ source_account: "second" }]);
});

test("a failed transit write rolls back changes to previously imported visits", async () => {
  using db = new Database(":memory:");
  initDb(db);
  const path = join(await mkdtemp(join(tmpdir(), "google-timeline-")), "Timeline.json");
  await Bun.write(path, JSON.stringify({ semanticSegments: [visit] }));
  await importTimelineData(db, path, "personal");

  const updated = { ...visit, endTime: "2026-01-01T12:07:00Z" };
  const transit = {
    startTime: updated.endTime,
    endTime: "2026-01-01T12:10:00Z",
    activity: {
      start: { latLng: "1°, 2°" }, end: { latLng: "1°, 2.001°" },
      distanceMeters: 100, topCandidate: { type: "WALKING" },
    },
  };
  await Bun.write(path, JSON.stringify({ semanticSegments: [updated, transit] }));
  db.run(`CREATE TRIGGER reject_transit BEFORE INSERT ON events WHEN NEW.type = 'location:transit'
          BEGIN SELECT RAISE(ABORT, 'transit rejected'); END`);
  await expect(importTimelineData(db, path, "personal")).rejects.toThrow("transit rejected");
  expect(db.query("SELECT raw_data FROM events").all()).toEqual([{ raw_data: JSON.stringify(visit) }]);
  db.run("DROP TRIGGER reject_transit");
  expect(await importTimelineData(db, path, "personal")).toEqual({ eventsAdded: 1, eventsUpdated: 1 });
});
