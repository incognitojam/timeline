import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { createSecretRoutes } from "../../api/secrets";
import { createSyncSourceRoutes } from "../../api/sync-sources";
import { deleteSecret, setSecret } from "../../config/secrets";
import { getAppStateDb } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { findSyncSource, runSourceOnce } from "../../sync/once";
import { DAY, importDrives } from "./parser";

const dongleId = "a".repeat(16);
const config = { dongleId };
const token = "synthetic.signature.test";
const oldToken = process.env.COMMA_JWT;
const end = Date.now() - 60_000;
const start = end - 1_440_000;
const route = {
  fullname: dongleId + "|00000001--abcdef",
  dongle_id: dongleId,
  start_time_utc_millis: start,
  end_time_utc_millis: end,
  distance: 12.4,
  url: "https://example.com/signed",
  start_lat: 42,
  segment_start_times: [start],
};

beforeEach(() => {
  delete process.env.COMMA_JWT;
  setSecret("COMMA_JWT", token);
});

afterEach(() => {
  if (oldToken !== undefined) process.env.COMMA_JWT = oldToken;
  deleteSecret("COMMA_JWT");
  const app = getAppStateDb();
  app.run("DELETE FROM sync_sources WHERE source='comma'");
  app.run("DELETE FROM sync_state WHERE source='comma:retry'");
  app.run("DELETE FROM sync_state WHERE source='comma:asset-retry'");
  app.run("DELETE FROM comma_drive_routes");
  using db = getDb();
  initDb(db);
  db.run("DELETE FROM events WHERE source='comma'");
});

test("web setup is opt-in, keeps the token out of settings and imports one drive per route", async () => {
  deleteSecret("COMMA_JWT");
  const app = new Hono().route("/", createSyncSourceRoutes("2h")).route("/", createSecretRoutes());
  const patch = (value: string) => app.request("/api/sync/sources/comma", {
    method: "PATCH", body: JSON.stringify({ settings: { dongleId: value } }),
  });
  const list = async () => {
    const { sources } = await (await app.request("/api/sync/sources")).json() as { sources: { name: string }[] };
    return sources.find(row => row.name === "comma");
  };
  expect(await list()).toMatchObject({ configured: false, enabled: false, effectiveInterval: "1h" });
  expect((await patch(token)).status).toBe(400);
  expect(await findSyncSource("comma").canSync(config)).toContain("JWT");
  expect(await (await patch(dongleId.toUpperCase())).json()).toMatchObject({ settings: config, enabled: false });
  const secret = await app.request("/api/secrets/COMMA_JWT", { method: "PUT", body: JSON.stringify({ value: token }) });
  expect(await secret.json()).toMatchObject({ source: "store" });
  const status = await list();
  expect(JSON.stringify(status)).not.toContain(token);
  expect(status).toMatchObject({ enabled: false, configured: true, secrets: [{ name: "COMMA_JWT", source: "store", canSet: true }] });
  const enable = await app.request("/api/sync/sources/comma", { method: "PATCH", body: JSON.stringify({ enabled: true }) });
  expect(await enable.json()).toMatchObject({ settings: config, enabled: true });

  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const run = (rows: unknown[]) => {
    api.mockResolvedValueOnce(Response.json([{ dongle_id: dongleId }])).mockResolvedValueOnce(Response.json(rows));
    return runSourceOnce("comma", { config });
  };
  const first = await run([route, route]);
  expect(first.result).toMatchObject({ success: true, eventsAdded: 1, eventsUpdated: 0 });
  expect(first.events.inserted.count).toBe(1);
  expect(api.mock.calls[0]?.[0]).toBe("https://api.comma.ai/v1/me/devices/");
  const url = new URL(String(api.mock.calls[1]?.[0]));
  expect(url.origin + url.pathname).toBe(`https://api.comma.ai/v1/devices/${dongleId}/routes_segments`);
  expect(Number(url.searchParams.get("end")) - Number(url.searchParams.get("start"))).toBe(8 * DAY);
  for (const [, init] of api.mock.calls) expect(init).toMatchObject({ redirect: "error", headers: { Authorization: "JWT " + token } });
  using db = getDb();
  const saved = db.query("SELECT * FROM events WHERE source='comma'").get();
  expect(saved).toMatchObject({
    type: "drive", title: "12.4 mi", duration_ms: end - start,
    timestamp: new Date(start).toISOString(), end_timestamp: new Date(end).toISOString(),
    raw_data: JSON.stringify({ miles: 12.4 }), latitude: null, longitude: null,
  });
  for (const sensitive of [dongleId, token, route.url, "start_lat", "segment_start_times"]) {
    expect(JSON.stringify([saved, first.syncLog])).not.toContain(sensitive);
  }
  expect((await run([])).events.deleted).toBe(0);
  expect((await run([route])).events.updated.count).toBe(0);
  const newer = { ...route, end_time_utc_millis: end + 1000, distance: 13 };
  expect((await run([newer, route])).events.updated.count).toBe(1);
  expect((await run([route, newer])).events.updated.count).toBe(0);
  const corrected = { ...route, segment_start_times: [start + 500], distance: null };
  expect((await run([corrected])).events.updated.count).toBe(1);
  expect(db.query("SELECT duration_ms,title,raw_data FROM events WHERE source='comma'").all()).toEqual([
    { duration_ms: end - start - 500, title: "13.0 mi", raw_data: '{"miles":13}' },
  ]);
  expect((await run([corrected])).events.updated.count).toBe(0);
  expect((await run([{ ...corrected, distance: 12.8 }])).events.updated.count).toBe(1);
  expect(db.query("SELECT title FROM events WHERE source='comma'").all()).toEqual([{ title: "12.8 mi" }]);
});

test("uses Connect's segment boundaries unless the start clock is bad and the ends agree", () => {
  using db = getDb();
  initDb(db);
  const read = db.query("SELECT timestamp,end_timestamp FROM events WHERE source='comma'");
  const importTimes = (first: number, last: number) => {
    const row = { ...route, segment_start_times: [first, start + 60_000], segment_end_times: [end - 60_000, last] };
    importDrives(db, dongleId, [row], start - 3 * DAY, end);
    return read.all();
  };
  const times = (a: number, b: number) => [{ timestamp: new Date(a).toISOString(), end_timestamp: new Date(b).toISOString() }];
  expect(importTimes(start + 1000, end - 2000)).toEqual(times(start + 1000, end - 2000));
  expect(importTimes(0, end - 9999)).toEqual(times(start, end));
  expect(importTimes(start - DAY - 1, end - 9999)).toEqual(times(start, end));
  expect(importTimes(start - DAY, end - 9999)).toEqual(times(start - DAY, end - 9999));
  expect(importTimes(start - DAY - 1, end - 10_000)).toEqual(times(start - DAY - 1, end - 10_000));
});

test("isolates contradictory distances while still saving other drives", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const rows = [route, { ...route, distance: 5 }, route, { ...route, fullname: dongleId + "|other", distance: 7 }];
  for (const batch of [rows, [...rows].reverse()]) {
    api.mockResolvedValueOnce(Response.json([{ dongle_id: dongleId }])).mockResolvedValueOnce(Response.json(batch));
    const report = await runSourceOnce("comma", { config });
    expect(report.result).toMatchObject({ success: true, metadata: { conflicts: 1 } });
    expect(JSON.stringify(report.syncLog)).not.toContain(dongleId);
    using db = getDb();
    expect(db.query("SELECT title FROM events WHERE source='comma'").all()).toEqual([{ title: "7.0 mi" }]);
  }
});

test("keeps the entire drive crossing the window and skips incomplete or out-of-range drives", () => {
  using db = getDb();
  initDb(db);
  const prefix = dongleId + "|";
  const rows = [
    { ...route, distance: null, length: 0, start_time_utc_millis: start + 0.3, segment_start_times: ["legacy"] },
    { fullname: prefix + "second", segment_start_times: [start + 0.2], segment_end_times: [end - 0.3] },
    { ...route, fullname: prefix + "third", end_time_utc_millis: null },
    { ...route, fullname: prefix + "old", end_time_utc_millis: end - 1 },
    { ...route, fullname: prefix + "future", end_time_utc_millis: end + 1 },
  ];
  expect(importDrives(db, dongleId, rows, end, end)).toMatchObject({ eventsAdded: 2, eventsUpdated: 0, incomplete: 2, conflicts: 0 });
  expect(db.query("SELECT duration_ms,title FROM events WHERE source='comma' ORDER BY title").all()).toEqual([
    { title: "0.0 mi", duration_ms: end - start },
    { title: "Distance unavailable", duration_ms: end - start },
  ]);
});

test("distinguishes cancellation and a request timeout without exposing abort reasons", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const cancelled = await runSourceOnce("comma", { config, signal: AbortSignal.abort(token) });
  expect(cancelled.result).toMatchObject({ skipped: true, metadata: { skipReason: "Sync cancelled" } });
  expect(JSON.stringify(cancelled.syncLog)).not.toContain(token);
  using timeout = spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(token));
  const expired = await runSourceOnce("comma", { config });
  expect(expired.result).toMatchObject({ success: false, error: "comma.ai request timed out" });
  expect(JSON.stringify(expired.syncLog)).not.toContain(token);
  expect(api).not.toHaveBeenCalled();
});

test("fails closed on wrong devices and malformed responses, with redacted failures and rate-limit cooldown", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const run = () => runSourceOnce("comma", { config });
  api.mockResolvedValueOnce(Response.json([]));
  expect((await run()).result?.error).toContain("not linked");
  expect(api).toHaveBeenCalledTimes(1);
  for (const body of [
    Response.json([route, { ...route, dongle_id: "b".repeat(16) }]),
    Response.json([route, { ...route, fullname: "b".repeat(16) + "|other" }]),
    Response.json([route, { ...route, distance: -1 }]),
    new Response(token),
    new Response(token, { status: 401 }),
  ]) {
    api.mockResolvedValueOnce(Response.json([{ dongle_id: dongleId }])).mockResolvedValueOnce(body);
    const report = await run();
    expect(report.result?.success).toBe(false);
    expect(report.events.inserted.count).toBe(0);
    expect(JSON.stringify(report.syncLog)).not.toContain(token);
  }
  api.mockRejectedValueOnce(new Error(token));
  expect((await run()).result?.error).toBe("Could not reach comma.ai");
  api.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "300" } }));
  expect((await run()).result?.error).toContain("429");
  api.mockClear();
  expect((await run()).result?.skipped).toBe(true);
  expect(api).not.toHaveBeenCalled();
});

const drive = {
  ...route, start_time_utc_millis: end - 170_000, segment_start_times: [],
  url: "https://chffrprivate.blob.core.windows.net/synthetic/drive?sig=private-test",
  maxqlog: 2, start_lng: -1.2, start_lat: 41.125,
};
const sample = (t: number, lng: number) => ({ t, lng, lat: 41, speed: 99, dist: 123 });
const chunk = (lng: number) => Response.json([sample(0, lng), sample(1, lng + 0.01)]);
const devices = () => Response.json([{ dongle_id: dongleId }]);

test("caches private GPS separately, leaves gaps, fills late segments and invalidates corrected times", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const app = getAppStateDb();
  const cache = () => app.query("SELECT * FROM comma_drive_routes").all();
  const sync = (rows: unknown[], ...segments: Response[]) => {
    api.mockClear();
    api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json(rows));
    for (const segment of segments) api.mockResolvedValueOnce(segment);
    return runSourceOnce("comma", { config });
  };

  const first = await sync([drive], chunk(1), new Response(null, { status: 404 }), Response.json([
    sample(120, 3), sample(121, 3.01), sample(122, 181), sample(123, 4), sample(124, 4.01),
    sample(160, 5), sample(161, 5.01),
  ]));
  expect(first.result).toMatchObject({ success: true, eventsAdded: 1, metadata: { gps: { requested: 3, saved: 2, missing: 1 } } });
  expect(api).toHaveBeenCalledTimes(5);
  for (const [i, [url, options]] of api.mock.calls.slice(2).entries()) {
    expect(url).toBe(`https://chffrprivate.blob.core.windows.net/synthetic/drive/${i}/coords.json?sig=private-test`);
    expect(options).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(options?.headers).toBeUndefined();
  }
  const line = (lng: number) => [[lng, 41], [lng + 0.01, 41]];
  expect(cache()).toMatchObject([{
    device: dongleId, log_id: "00000001--abcdef",
    start_lat: drive.start_lat, start_lng: drive.start_lng, end_lng: 5.01, end_lat: 41,
    tracks: JSON.stringify([line(1), line(3), line(4), line(5)]), segment_counts: "[1,0,3]",
  }]);
  using db = getDb();
  const event = db.query("SELECT * FROM events WHERE source='comma'").get();
  for (const value of [dongleId, "abcdef", "41.125", "private-test", "speed", "coords.json", "chffrprivate"]) {
    expect(JSON.stringify([event, first.syncLog])).not.toContain(value);
  }
  expect(JSON.stringify(cache())).not.toMatch(/private-test|speed|chffrprivate/);
  expect(cache()[0]).toMatchObject({ retry_at: expect.any(Number) });
  const retry = app.query<{ delay: number }, [number]>("SELECT retry_at - ? AS delay FROM comma_drive_routes").get(Date.now());
  expect(retry?.delay).toBeGreaterThan(0);
  expect(retry?.delay).toBeLessThanOrEqual(15 * 60_000);
  await sync([{ ...drive, start_lat: 40 }]);
  expect(api).toHaveBeenCalledTimes(2);
  expect(cache()).toMatchObject([{ start_lat: 40 }]);
  app.run("UPDATE comma_drive_routes SET retry_at=0");
  const second = await sync([drive], chunk(2));
  expect(second.result).toMatchObject({ success: true, eventsAdded: 0, eventsUpdated: 0, metadata: { gps: { saved: 1 } } });
  expect(api).toHaveBeenCalledTimes(3);
  expect(api.mock.calls[2][0]).toContain("/1/coords.json");
  expect(cache()).toMatchObject([{ tracks: JSON.stringify([line(1), line(2), line(3), line(4), line(5)]) }]);
  await sync([drive]);
  expect(api).toHaveBeenCalledTimes(2);
  await sync([{ ...drive, maxqlog: 3 }], Response.json([sample(169, 6), sample(170, 6.01)]));
  expect(cache()).toMatchObject([{ end_lng: 6.01 }]);
  expect(api.mock.calls[2][0]).toContain("/3/coords.json");
  await sync([{ ...drive, end_time_utc_millis: end - 5000, maxqlog: -1 }]);
  expect(cache()).toMatchObject([{ tracks: null, end_lat: null, segment_counts: "[]" }]);
});

test("refuses non-asset URLs and still saves metadata when route files are unavailable", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const withUsername = new URL("https://chffrprivate.azureedge.net/test");
  withUsername.username = "example.com";
  const rows = [
    "http://chffrprivate.azureedge.net/test", "https://chffrprivate.azureedge.net.example.com/test",
    withUsername.href, "https://chffrprivate.blob.core.windows.net:999/test",
    "https://example.com/test", "invalid",
  ].map((url, i) => ({ ...drive, url, fullname: dongleId + "|test" + i }));
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json([...rows, drive])).mockRejectedValueOnce(new Error(drive.url));
  const result = await runSourceOnce("comma", { config });
  expect(api).toHaveBeenCalledTimes(3);
  expect(result.result).toMatchObject({ success: true, eventsAdded: 7, metadata: { gps: { missing: 1 } } });
  expect(JSON.stringify(result.syncLog)).not.toContain("private-test");
  const endpoints = getAppStateDb().query("SELECT count(*) AS n FROM comma_drive_routes WHERE tracks IS NULL AND start_lat IS NOT NULL").get();
  expect(endpoints).toEqual({ n: 7 });
});

test("honors asset rate limits while refreshing drive summaries", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const rows = [{ ...drive, url: "https://chffrprivate.azureedge.net/example" }];
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json(rows))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "300" } }));
  await runSourceOnce("comma", { config });
  expect(api).toHaveBeenCalledTimes(3);
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json([{ ...rows[0], distance: 10 }]));
  const updated = await runSourceOnce("comma", { config });
  expect(updated.result).toMatchObject({ success: true, eventsUpdated: 1, metadata: { gps: { requested: 0 } } });
  expect(api).toHaveBeenCalledTimes(5);
});

test("bad segments cannot block other drives or supply an endpoint from mid-drive", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const rows = ["a", "b", "c"].map(id => ({ ...drive, fullname: dongleId + "|" + id, maxqlog: 0, start_lng: null }));
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json(rows))
    .mockRejectedValueOnce(new Error(drive.url))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(Response.json([sample(25, 1), sample(26, 1.01)]));
  const first = await runSourceOnce("comma", { config });
  expect(first.result).toMatchObject({ success: true, eventsAdded: 3, metadata: { gps: { requested: 3, saved: 1, missing: 2 } } });
  const db = getAppStateDb();
  const cache = db.query("SELECT start_lat,end_lat,tracks FROM comma_drive_routes WHERE log_id='c'").get();
  expect(cache).toEqual({ start_lat: null, end_lat: null, tracks: "[[[1,41],[1.01,41]]]" });
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json(rows));
  const next = await runSourceOnce("comma", { config });
  expect(next.result).toMatchObject({ success: true, metadata: { gps: { requested: 0 } } });
});

test("resumes long drives and keeps explicit endpoints ahead of GPS estimates", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const rows = [{ ...drive, maxqlog: 91, start_time_utc_millis: end - 5_461_000, end_lat: 42, end_lng: 15 }];
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json(rows));
  for (let i = 0; i < 90; i++) api.mockResolvedValueOnce(chunk(i));
  const first = await runSourceOnce("comma", { config });
  expect(first.result).toMatchObject({ success: true, metadata: { gps: { requested: 90, saved: 90 } } });
  api.mockClear();
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json(rows))
    .mockResolvedValueOnce(chunk(90)).mockResolvedValueOnce(Response.json([sample(5460, 91), sample(5461, 91.01)]));
  const next = await runSourceOnce("comma", { config });
  expect(next.result).toMatchObject({ success: true, metadata: { gps: { requested: 2, saved: 2 } } });
  expect(api.mock.calls[2][0]).toContain("/90/coords.json");
  const cache = getAppStateDb().query("SELECT end_lng, json_array_length(tracks) AS n FROM comma_drive_routes").get();
  expect(cache).toEqual({ end_lng: 15, n: 92 });
});

test("a growing drive retains the earlier minutes and clears its old endpoint", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const short = { ...drive, end_time_utc_millis: end - 110_000, maxqlog: 0 };
  const cache = () => getAppStateDb().query("SELECT end_lng,tracks FROM comma_drive_routes").get();
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json([short]))
    .mockResolvedValueOnce(Response.json([sample(55, 2), sample(56, 3)]));
  await runSourceOnce("comma", { config });
  expect(cache()).toEqual({ end_lng: 3, tracks: "[[[2,41],[3,41]]]" });
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json([drive]))
    .mockResolvedValueOnce(chunk(4)).mockResolvedValueOnce(new Response(null, { status: 404 }));
  const second = await runSourceOnce("comma", { config });
  expect(second.result).toMatchObject({ eventsUpdated: 1, metadata: { gps: { saved: 1, requested: 2 } } });
  expect(api.mock.calls[5][0]).toContain("/1/coords.json");
  expect(cache()).toEqual({ end_lng: null, tracks: "[[[2,41],[3,41]],[[4,41],[4.01,41]]]" });
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json([{ ...drive, start_time_utc_millis: start, url: null }]));
  await runSourceOnce("comma", { config });
  expect(cache()).toEqual({ end_lng: null, tracks: null });
});

test("prioritizes the newest drive and leaves budget for earlier uploads", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const earlier = { ...drive, fullname: dongleId + "|other", end_time_utc_millis: start, start_time_utc_millis: start - 60_000, maxqlog: 0 };
  const recent = { ...drive, url: drive.url.replace("/drive?", "/recent?"), start_time_utc_millis: end - 100 * 60_000, maxqlog: 99 };
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json([earlier, recent]));
  for (let i = 0; i < 31; i++) api.mockResolvedValueOnce(chunk(i));
  await runSourceOnce("comma", { config });
  expect(api.mock.calls[2][0]).toContain("/recent/0/coords.json");
  expect(api.mock.calls[32][0]).toContain("/drive/0/coords.json");
});

test("reports committed events and a sanitized failure if the private cache cannot be saved", async () => {
  using api = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  api.mockResolvedValueOnce(devices()).mockResolvedValueOnce(Response.json([drive]));
  const db = getAppStateDb();
  db.run("CREATE TEMP TRIGGER fail_route BEFORE INSERT ON comma_drive_routes BEGIN SELECT raise(ABORT,'private-test'); END");
  try {
    const report = await runSourceOnce("comma", { config });
    expect(report.result).toMatchObject({ success: false, eventsAdded: 1, error: "Drive summaries saved but could not update comma.ai routes" });
    expect(report.events.inserted.count).toBe(1);
    expect(JSON.stringify(report.syncLog)).not.toContain("private-test");
  } finally {
    db.run("DROP TRIGGER temp.fail_route");
  }
});
