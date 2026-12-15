import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { wrapDatabase } from "../../db/pool";
import { Database } from "../../db/sqlite";
import { getDb, initDb } from "../../db/schema";
import { evictMedia } from "../../media/eviction";
import { contentHashAtPath } from "../../media/registry";
import {
  LocalMediaStore,
  readOrRestore,
  type RemoteBlobStore,
  setMediaStoreOverride,
  WriteThroughMediaStore,
} from "../../media/storage";
import { THUMBHASH_QUEUE_SQL } from "../../media/thumbhash";
import { runSourceOnce } from "../../sync/once";
import { ARTWORK_PER_SYNC, playArtwork, syncArtwork } from "./artwork";

class FakeRemote implements RemoteBlobStore {
  readonly blobs = new Map<string, Buffer>();
  async put(hash: string, content: Uint8Array) {
    this.blobs.set(hash, Buffer.from(content));
  }
  async has(hash: string) {
    return this.blobs.has(hash);
  }
  async get(hash: string) {
    return this.blobs.get(hash) ?? null;
  }
  async presentHashes(hashes: Iterable<string>) {
    return new Set([...hashes].filter((hash) => this.blobs.has(hash)));
  }
}

const id = (char: string) => char.repeat(32);
/** The file name artwork of this kind and tag is stored under. */
const file = (kind: string, tag: string) => `${kind}-${createHash("sha256").update(tag).digest("hex").slice(0, 16)}.webp`;
const image = (shade: number) =>
  sharp({ create: { width: 32, height: 18, channels: 3, background: { r: shade, g: 40, b: 90 } } }).webp().toBuffer();

test("a sync keeps a copy of each play's images, once, and never fails over one", async () => {
  const user = id("9"),
    serverId = id("B"),
    series = id("5");
  // Tags the fake server gives each item's images; the route returns bytes that differ by tag.
  const items: Record<string, object> = {
    [id("1")]: { ImageTags: { Primary: "still1" }, ParentBackdropItemId: series, ParentBackdropImageTags: ["series1"] },
    [id("2")]: { ImageTags: { Primary: "still2" }, ParentBackdropItemId: series, ParentBackdropImageTags: ["series1"] },
    [id("3")]: { ImageTags: { Primary: "poster3" }, BackdropImageTags: ["backdrop3"] },
    [id("4")]: { ImageTags: { Primary: "gone4" } },
    [id("6")]: { BackdropImageTags: ["flaky6"] },
  };
  const types: Record<string, string> = { [id("1")]: "Episode", [id("2")]: "Episode" };
  // The seventh item was deleted from the server before Timeline ever asked about it.
  const played = [...Object.keys(items), id("7")];
  const rows = played.map((item, i) => [
    String(i + 1), `2026-07-1${i} 20:00:00`, user, item, types[item] ?? "Movie", "Title " + i, "DirectPlay", "Example Player", "Example Screen", "600",
  ]);
  let flaky = true;
  let known = true;
  const imageRequests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/System/Info/Public") return Response.json({ Id: serverId });
      if (url.pathname === "/Items") {
        const asked = url.searchParams.get("ids")!.split(",");
        return Response.json({ Items: known ? asked.filter((item) => items[item]).map((item) => ({ Id: item, ...items[item] })) : [] });
      }
      const picture = /^\/Items\/([0-9a-f]{32})\/Images\/(Primary|Backdrop)$/.exec(url.pathname);
      if (picture) {
        const tag = url.searchParams.get("tag")!;
        imageRequests.push(`${picture[1]![0]} ${picture[2]} ${tag}`);
        expect(url.searchParams.get("maxWidth")).toBe("800");
        expect(url.searchParams.get("format")).toBe("Webp");
        if (tag === "gone4") return new Response("no image", { status: 404 });
        if (tag === "flaky6" && flaky) return new Response("busy", { status: 500 });
        return new Response(await image(tag.length * 20 + tag.charCodeAt(tag.length - 1)), { headers: { "Content-Type": "image/webp" } });
      }
      const sql: string = (await req.json()).CustomQueryString;
      const first = sql.includes("rowid > 0");
      return Response.json({
        colums: ["RowId", "DateCreated", "UserId", "ItemId", "ItemType", "ItemName", "PlaybackMethod", "ClientName", "DeviceName", "PlayDuration"],
        results: first ? rows : [],
        message: first ? "" : "Query executed, no data returned.",
      });
    },
  });
  const root = mkdtempSync(join(tmpdir(), "jellyfin-artwork-"));
  const local = new LocalMediaStore(root);
  const remote = new FakeRemote();
  const store = new WriteThroughMediaStore(local, remote);
  setMediaStoreOverride(store);
  const token = process.env.JELLYFIN_TOKEN;
  process.env.JELLYFIN_TOKEN = "synthetic";
  try {
    const run = async () => {
      imageRequests.length = 0;
      const { result } = await runSourceOnce("jellyfin", { config: { users: [user], url: server.url.href, timezone: "UTC" } });
      expect(result?.error).toBeUndefined();
      expect(result?.success).toBe(true);
      return result?.metadata?.artwork;
    };
    using db = getDb();
    initDb(db);
    const stored = () =>
      db
        .query<{ item: string; kind: string; version: string; status: string; storage_path: string | null }, [string]>(
          "SELECT substr(item_key, 34, 1) AS item, kind, version, status, storage_path FROM artwork WHERE item_key LIKE ? || '/%' ORDER BY item_key, kind",
        )
        .all(serverId.toLowerCase());

    const attachmentRows = () => ({
      rows: db.query("SELECT COUNT(*) AS n FROM attachments").get(),
      thumbhashQueue: db.query(THUMBHASH_QUEUE_SQL).all().length,
    });
    const attachmentsBefore = attachmentRows();

    // One request per episode still, one for the series the two episodes share, one per film.
    expect(await run()).toEqual({ stored: 4, missing: 1, failed: 1, waiting: 1, errors: ["Jellyfin HTTP 500"] });
    expect(imageRequests.sort()).toEqual([
      "1 Primary still1",
      "2 Primary still2",
      "3 Backdrop backdrop3",
      "4 Primary gone4",
      "5 Backdrop series1",
      "6 Backdrop flaky6",
    ]);
    expect(stored().map((row) => `${row.item} ${row.kind} ${row.version} ${row.status}`)).toEqual([
      "1 primary still1 stored",
      "2 primary still2 stored",
      "3 backdrop backdrop3 stored",
      "4 primary gone4 missing",
      "5 backdrop series1 stored",
      "6 backdrop flaky6 failed",
    ]);
    const still = db
      .query<{ thumbhash: string; file_size: number; storage_path: string }, []>(
        "SELECT thumbhash, file_size, storage_path FROM artwork WHERE version = 'still1'",
      )
      .get()!;
    expect(still).toMatchObject({ storage_path: `jellyfin/artwork/${serverId.toLowerCase()}/${id("1")}/${file("primary", "still1")}` });
    expect(still.thumbhash.length).toBeGreaterThan(10);
    expect(still.file_size).toBeGreaterThan(0);

    // Artwork is not an attachment: the sync left nothing new for the Attachments view, the thumbhash job or the
    // description job, which all read the attachments table.
    expect(attachmentRows()).toEqual(attachmentsBefore);

    // The failed download is asked for again; nothing already answered is.
    flaky = false;
    const none = { stored: 0, missing: 0, failed: 0, waiting: 0, errors: [] };
    expect(await run()).toEqual({ ...none, stored: 1 });
    expect(imageRequests).toEqual(["6 Backdrop flaky6"]);
    expect(await run()).toEqual(none);
    expect(imageRequests).toEqual([]);

    // A new tag is a new image, stored at a new path. The image it replaces keeps its row, so its file stays
    // known to the media inventory and eviction.
    items[id("1")] = { ...items[id("1")], ImageTags: { Primary: "still1b" } };
    expect(await run()).toEqual({ ...none, stored: 1 });
    expect(imageRequests).toEqual(["1 Primary still1b"]);
    expect(stored().slice(0, 2)).toMatchObject([
      { version: "still1", status: "stored" },
      { version: "still1b", status: "stored", storage_path: `jellyfin/artwork/${serverId.toLowerCase()}/${id("1")}/${file("primary", "still1b")}` },
    ]);

    // Items deleted from the server keep their images and are not asked about again.
    known = false;
    expect(await run()).toEqual(none);
    expect(imageRequests).toEqual([]);
    expect(stored().filter((row) => row.status === "stored")).toHaveLength(6);

    const events = db
      .query<{ id: number; source_account: string; type: string; raw_data: string; item: string }, [string]>(
        "SELECT id, source_account, type, raw_data, substr(json_extract(raw_data, '$.session.ItemId'), 1, 1) AS item FROM events WHERE source = 'jellyfin' AND source_account = ? ORDER BY item",
      )
      .all(serverId + "/" + user);
    const shown = async () => {
      const artwork = await playArtwork(wrapDatabase(db), events);
      return Object.fromEntries(events.map((event) => [event.item, artwork[event.id]?.path.split("/").at(-1)]));
    };
    expect(await shown()).toEqual({
      "1": file("primary", "still1b"),
      "2": file("primary", "still2"),
      "3": file("backdrop", "backdrop3"),
      "4": undefined,
      "6": file("backdrop", "flaky6"),
      "7": undefined,
    });
    // An episode with no still of its own falls back to its series.
    db.run("DELETE FROM artwork WHERE version = 'still2'");
    expect((await shown())["2"]).toBe(file("backdrop", "series1"));

    // Every image went to the durable store as it was saved, so eviction may drop the local copies…
    const paths = stored().flatMap((row) => (row.storage_path ? [row.storage_path] : []));
    expect(remote.blobs.size).toBe(6);
    const evicted = await evictMedia(db, local, remote, 0, { dryRun: false });
    expect(evicted).toMatchObject({ evicted: 5, failed: 0 });
    expect(paths.filter((path) => existsSync(join(root, path)))).toEqual([]);
    // …and the media route's lookup brings one back when it is next asked for.
    const restored = await readOrRestore(store, paths[0]!, () => contentHashAtPath(db, paths[0]!));
    expect(restored?.fileSize).toBeGreaterThan(0);
    expect(existsSync(join(root, paths[0]!))).toBe(true);
  } finally {
    // The test database is shared with the other Jellyfin test files.
    using db = getDb();
    db.run("DELETE FROM events WHERE source = 'jellyfin' AND source_account = ?", [serverId + "/" + user]);
    db.run("DELETE FROM artwork WHERE source = 'jellyfin' AND item_key >= ? AND item_key < ?", [serverId.toLowerCase() + "/", serverId.toLowerCase() + "0"]);
    setMediaStoreOverride(null);
    if (token === undefined) delete process.env.JELLYFIN_TOKEN;
    else process.env.JELLYFIN_TOKEN = token;
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

const server = id("c");
const account = server + "/" + id("9");
const hex = (n: number) => n.toString(16).padStart(32, "0");

/** A database holding the given plays, the first the oldest. */
function database(plays: { type?: string; raw: object }[]) {
  const db = new Database(":memory:");
  initDb(db);
  plays.forEach((play, i) =>
    db.run("INSERT INTO events (source, source_account, source_id, type, timestamp, raw_data) VALUES ('jellyfin', ?, ?, ?, ?, ?)", [
      account,
      "play/" + i,
      play.type ?? "jellyfin:movie",
      new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      JSON.stringify(play.raw),
    ]),
  );
  return db;
}
const film = (n: number, tag = "tag") => ({ raw: { session: { ItemId: hex(n) }, item: { Id: hex(n), ImageTags: {}, BackdropImageTags: [tag] } } });

/** A stand-in for the server's image route: records what was asked and answers by rule. */
function images(answer: (path: string) => Response | Promise<Response> = () => new Response(null, { status: 404 })) {
  const asked: string[] = [];
  const fetchImage = async (path: string) => {
    asked.push(path.replace(/^\/Items\/0*([0-9a-f]+)\/Images\/(\w+)\?.*?(?:tag=(\w+))?$/, "$1 $2 $3").trim());
    return answer(path);
  };
  return { asked, fetchImage };
}
const picture = async () => new Response(await image(120), { headers: { "Content-Type": "image/webp" } });
const none = { stored: 0, missing: 0, failed: 0, waiting: 0, errors: [] };

test("one sync asks for a bounded number of images, the latest plays first", async () => {
  using db = database(Array.from({ length: ARTWORK_PER_SYNC + 5 }, (_, i) => film(i + 1)));
  const gone = images();
  expect(await syncArtwork(db, server, gone.fetchImage)).toEqual({ ...none, missing: ARTWORK_PER_SYNC, waiting: 5 });
  expect(gone.asked[0]).toBe(`${(ARTWORK_PER_SYNC + 5).toString(16)} Backdrop tag`);
  gone.asked.length = 0;
  expect(await syncArtwork(db, server, gone.fetchImage)).toEqual({ ...none, missing: 5 });
  expect(gone.asked).toHaveLength(5);
});

test("plays holding different tags for one image ask for the latest play's, once", async () => {
  using db = database([
    film(1, "old"),
    film(1, "new"),
    // Two episodes of one series, synced when its backdrop had different tags.
    { type: "jellyfin:episode", raw: { session: { ItemId: hex(2) }, item: { ImageTags: {}, BackdropImageTags: [], ParentBackdropItemId: hex(9), ParentBackdropImageTags: ["seriesold"] } } },
    { type: "jellyfin:episode", raw: { session: { ItemId: hex(3) }, item: { ImageTags: {}, BackdropImageTags: [], ParentBackdropItemId: hex(9), ParentBackdropImageTags: ["seriesnew"] } } },
  ]);
  const server_ = images(picture);
  expect(await syncArtwork(db, server, server_.fetchImage)).toEqual({ ...none, stored: 2 });
  expect(server_.asked.sort()).toEqual(["1 Backdrop new", "9 Backdrop seriesnew"]);
  for (let run = 0; run < 3; run++) expect(await syncArtwork(db, server, server_.fetchImage)).toEqual(none);
  expect(server_.asked).toHaveLength(2);
});

test("images that keep failing go to the back of the queue instead of blocking it", async () => {
  using db = database([film(1), film(2), film(3), film(4), film(5)]);
  // The three latest plays' images always fail.
  const flaky = images((path) => (/0[345]\/Images/.test(path) ? new Response("busy", { status: 500 }) : picture()));
  expect(await syncArtwork(db, server, flaky.fetchImage)).toEqual({ ...none, failed: 3, waiting: 5, errors: ["Jellyfin HTTP 500"] });
  expect(flaky.asked).toEqual(["5 Backdrop tag", "4 Backdrop tag", "3 Backdrop tag"]);
  flaky.asked.length = 0;
  expect(await syncArtwork(db, server, flaky.fetchImage)).toMatchObject({ stored: 2, failed: 3, waiting: 3 });
  expect(flaky.asked.slice(0, 2)).toEqual(["2 Backdrop tag", "1 Backdrop tag"]);
  expect(db.query("SELECT status, COUNT(*) AS n FROM artwork GROUP BY status ORDER BY status").all()).toEqual([
    { status: "failed", n: 3 },
    { status: "stored", n: 2 },
  ]);
});

test("an image the server lacked is asked for again after a month, ahead of ones that keep failing", async () => {
  using db = database([film(1), film(2), film(3), film(4)]);
  const flaky = images((path) => new Response(null, { status: /01\/Images/.test(path) ? 404 : 500 }));
  expect(await syncArtwork(db, server, flaky.fetchImage)).toMatchObject({ missing: 0, failed: 3, waiting: 4 });
  expect(await syncArtwork(db, server, flaky.fetchImage)).toMatchObject({ missing: 1, failed: 3 });
  flaky.asked.length = 0;
  // Within the month the missing image is left alone.
  await syncArtwork(db, server, flaky.fetchImage);
  expect(flaky.asked).not.toContain("1 Backdrop tag");
  db.run("UPDATE artwork SET fetched_at = datetime('now', '-40 days') WHERE status = 'missing'");
  flaky.asked.length = 0;
  await syncArtwork(db, server, flaky.fetchImage);
  expect(flaky.asked[0]).toBe("1 Backdrop tag");
});

test("an untagged image is settled by any answer for it, and a stored image clears versions that only failed", async () => {
  const snapshot = { SeriesId: hex(9) };
  using db = database([
    // An episode whose series backdrop was once asked for by tag, and failed.
    { type: "jellyfin:episode", raw: { session: { ItemId: hex(2) }, item: { ImageTags: {}, BackdropImageTags: [], ParentBackdropItemId: hex(9), ParentBackdropImageTags: ["t"] } } },
  ]);
  let status = 500;
  const server_ = images(() => (status === 200 ? picture() : new Response(null, { status })));
  expect(await syncArtwork(db, server, server_.fetchImage)).toMatchObject({ failed: 1 });
  // The plugin play stops naming the series backdrop; an activity-log play of the series still wants it, untagged.
  db.run("UPDATE events SET raw_data = ?", [JSON.stringify({ session: { ItemId: hex(2) }, item: { ImageTags: {}, BackdropImageTags: ["own"] } })]);
  db.run("INSERT INTO events (source, source_account, source_id, type, timestamp, raw_data) VALUES ('jellyfin', ?, 'activity', 'jellyfin:episode', '2026-02-01T00:00:00.000Z', ?)", [
    account,
    JSON.stringify({ start: { ItemId: hex(3), item: snapshot }, stop: null, estimatedElapsedMs: null }),
  ]);
  status = 200;
  server_.asked.length = 0;
  expect(await syncArtwork(db, server, server_.fetchImage)).toMatchObject({ stored: 3, failed: 0, waiting: 0 });
  expect(server_.asked.sort()).toEqual(["2 Backdrop own", "3 Primary", "9 Backdrop"]);
  // The failed tagged row is gone, and nothing is asked for again.
  expect(db.query("SELECT COUNT(*) AS n FROM artwork WHERE status = 'failed'").get()).toEqual({ n: 0 });
  for (let run = 0; run < 3; run++) expect(await syncArtwork(db, server, server_.fetchImage)).toEqual(none);
  expect(server_.asked).toHaveLength(3);
});

test("stops asking when the server says to wait or can't be reached", async () => {
  for (const status of [429, 503]) {
    using db = database([film(1), film(2), film(3)]);
    let calls = 0;
    const limited = images(() => new Response(null, { status: ++calls === 2 ? status : 404 }));
    expect(await syncArtwork(db, server, limited.fetchImage)).toEqual({ ...none, missing: 1, waiting: 2 });
    expect(calls).toBe(2);
  }
  using db = database([film(1), film(2), film(3), film(4)]);
  const down = images(() => {
    throw new Error("connection refused");
  });
  expect(await syncArtwork(db, server, down.fetchImage)).toEqual({ ...none, failed: 3, waiting: 4, errors: ["connection refused"] });
  expect(down.asked).toHaveLength(3);

  const aborted = new AbortController();
  aborted.abort();
  await expect(syncArtwork(db, server, down.fetchImage, aborted.signal)).rejects.toThrow();
});

test("an answer that can't be kept as artwork is recorded, not stored and not asked for again", async () => {
  using db = database([film(1), film(2), film(3), film(4), film(5)]);
  const truncated = (await sharp({ create: { width: 64, height: 64, channels: 3, background: "#456" } }).jpeg().toBuffer()).subarray(0, 200);
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
    cancel: () => {
      cancelled = true;
    },
  });
  const answers: Record<string, () => Response> = {
    "4": () => new Response("<html>sign in</html>", { headers: { "Content-Type": "text/html" } }),
    "3": () => new Response("x", { headers: { "Content-Length": String(11 * 1024 * 1024) } }),
    // No length given and no end: reading stops once it passes the limit.
    "2": () => new Response(endless),
    "1": () => new Response(new Uint8Array(0)),
    // A JPEG cut off after its header.
    "5": () => new Response(truncated),
  };
  const odd = images((path) => answers[/0([1-5])\/Images/.exec(path)?.[1] ?? ""]!());
  const result = await syncArtwork(db, server, odd.fetchImage);
  expect(result).toMatchObject({ stored: 0, missing: 5, failed: 0, waiting: 0 });
  expect(result.errors).toEqual(["Artwork is not an image", "Jellyfin image is larger than 10485760 bytes"]);
  expect(cancelled).toBe(true);
  expect(db.query("SELECT status, COUNT(*) AS n FROM artwork GROUP BY status").all()).toEqual([{ status: "missing", n: 5 }]);
  expect(await syncArtwork(db, server, odd.fetchImage)).toEqual(none);
  expect(odd.asked).toHaveLength(5);
});

test("an activity-log play, whose item snapshot has no tags, gets its images by where Jellyfin keeps them", async () => {
  const snapshot = { Name: "Low Water", SeriesName: "Lantern Row", SeriesId: hex(9) };
  using db = database([
    // The series is known only from the stop row's snapshot.
    { type: "jellyfin:episode", raw: { start: { ItemId: hex(1), item: null }, stop: { item: snapshot }, estimatedElapsedMs: 1000 } },
    { type: "jellyfin:movie", raw: { start: { ItemId: hex(2).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"), item: null }, stop: null, estimatedElapsedMs: null } },
    // Unresolved: neither a film nor an episode, so there is nothing to ask for.
    { type: "jellyfin:activity", raw: { start: { ItemId: hex(3), item: null }, stop: null, estimatedElapsedMs: null } },
    // A plugin play whose item the server no longer had: asking would only be refused.
    { raw: { session: { ItemId: hex(4) } } },
  ]);
  const server_ = images((path) => (path.includes("/Primary") ? picture() : new Response(null, { status: 404 })));
  expect(await syncArtwork(db, server, server_.fetchImage)).toEqual({ ...none, stored: 2, missing: 2 });
  expect(server_.asked.sort()).toEqual(["1 Primary", "2 Backdrop", "2 Primary", "9 Backdrop"]);
  expect(await syncArtwork(db, server, server_.fetchImage)).toEqual(none);

  const events = db.query<{ id: number; source_account: string; type: string; raw_data: string }, []>("SELECT id, source_account, type, raw_data FROM events ORDER BY id").all();
  const shown = await playArtwork(wrapDatabase(db), events);
  expect(events.map((event) => (shown[event.id]?.path.includes("/primary-") ? "still or poster" : "none"))).toEqual(["still or poster", "still or poster", "none", "none"]);
});

test("a play shows the image its item now has, not one it used to have", async () => {
  using db = database([film(1, "backdrop")]);
  const server_ = images(picture);
  await syncArtwork(db, server, server_.fetchImage);
  // The backdrop is removed in Jellyfin and a poster published; the sync rewrites the play's item.
  db.run("UPDATE events SET raw_data = ?", [JSON.stringify({ session: { ItemId: hex(1) }, item: { ImageTags: { Primary: "poster" }, BackdropImageTags: [] } })]);
  const [event] = db.query<{ id: number; source_account: string; type: string; raw_data: string }, []>("SELECT id, source_account, type, raw_data FROM events").all();
  expect(await playArtwork(wrapDatabase(db), [event!])).toEqual({});
  expect(await syncArtwork(db, server, server_.fetchImage)).toEqual({ ...none, stored: 1 });
  expect((await playArtwork(wrapDatabase(db), [event!]))[event!.id]?.path).toContain("/primary-");
});

test("stored values that are not IDs or tags never reach a request or a storage path", async () => {
  using db = database([
    { type: "jellyfin:episode", raw: { session: { ItemId: hex(1) }, item: { ImageTags: { Primary: 7 }, BackdropImageTags: [], ParentBackdropItemId: "../../../discord/x", ParentBackdropImageTags: ["t1"] } } },
    { raw: { session: { ItemId: "../../etc" }, item: { ImageTags: {}, BackdropImageTags: ["t2"] } } },
  ]);
  const server_ = images(picture);
  expect(await syncArtwork(db, server, server_.fetchImage)).toEqual(none);
  expect(server_.asked).toEqual([]);
  expect(await syncArtwork(db, "../../elsewhere", server_.fetchImage)).toEqual({ ...none, errors: ["Jellyfin's server ID is not an ID"] });
});
