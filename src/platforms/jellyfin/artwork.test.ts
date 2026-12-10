import { expect, test } from "bun:test";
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
    expect(await run()).toEqual({ stored: 4, missing: 1, failed: 1, waiting: 1 });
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
    ]);
    const still = db
      .query<{ width: number; height: number; thumbhash: string; file_size: number; storage_path: string }, []>(
        "SELECT width, height, thumbhash, file_size, storage_path FROM artwork WHERE version = 'still1'",
      )
      .get()!;
    expect(still).toMatchObject({ width: 32, height: 18, storage_path: `jellyfin/artwork/${serverId.toLowerCase()}/${id("1")}/primary-still1.webp` });
    expect(still.thumbhash.length).toBeGreaterThan(10);
    expect(still.file_size).toBeGreaterThan(0);

    // Artwork is not an attachment: the sync left nothing new for the Attachments view, the thumbhash job or the
    // description job, which all read the attachments table.
    expect(attachmentRows()).toEqual(attachmentsBefore);

    // The failed download is asked for again; nothing already answered is.
    flaky = false;
    expect(await run()).toEqual({ stored: 1, missing: 0, failed: 0, waiting: 0 });
    expect(imageRequests).toEqual(["6 Backdrop flaky6"]);
    expect(await run()).toEqual({ stored: 0, missing: 0, failed: 0, waiting: 0 });
    expect(imageRequests).toEqual([]);

    // A new tag is a new image, stored at a new path.
    items[id("1")] = { ...items[id("1")], ImageTags: { Primary: "still1b" } };
    expect(await run()).toEqual({ stored: 1, missing: 0, failed: 0, waiting: 0 });
    expect(imageRequests).toEqual(["1 Primary still1b"]);
    expect(stored()[0]).toMatchObject({ version: "still1b", storage_path: `jellyfin/artwork/${serverId.toLowerCase()}/${id("1")}/primary-still1b.webp` });

    // Items deleted from the server keep their images and are not asked about again.
    known = false;
    expect(await run()).toEqual({ stored: 0, missing: 0, failed: 0, waiting: 0 });
    expect(imageRequests).toEqual([]);
    expect(stored().filter((row) => row.status === "stored")).toHaveLength(5);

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
      "1": "primary-still1b.webp",
      "2": "primary-still2.webp",
      "3": "backdrop-backdrop3.webp",
      "4": undefined,
      "6": "backdrop-flaky6.webp",
      "7": undefined,
    });
    // An episode with no still of its own falls back to its series.
    db.run("DELETE FROM artwork WHERE version = 'still2'");
    expect((await shown())["2"]).toBe("backdrop-series1.webp");

    // Every image went to the durable store as it was saved, so eviction may drop the local copies…
    const paths = stored().flatMap((row) => (row.storage_path ? [row.storage_path] : []));
    expect(remote.blobs.size).toBe(6);
    const evicted = await evictMedia(db, local, remote, 0, { dryRun: false });
    expect(evicted).toMatchObject({ evicted: 4, failed: 0 });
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

function plays(count: number) {
  const db = new Database(":memory:");
  initDb(db);
  for (let i = 0; i < count; i++) {
    const item = i.toString(16).padStart(32, "0");
    db.run(
      "INSERT INTO events (source, source_account, source_id, type, timestamp, raw_data) VALUES ('jellyfin', ?, ?, 'jellyfin:movie', ?, ?)",
      [id("c") + "/" + id("9"), "session/" + i, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), JSON.stringify({ session: { ItemId: item }, item: { Id: item, BackdropImageTags: ["tag"] } })],
    );
  }
  return db;
}

test("one sync asks for a bounded number of images, the latest plays first", async () => {
  using db = plays(ARTWORK_PER_SYNC + 5);
  const asked: string[] = [];
  const gone = async (path: string) => {
    asked.push(path);
    return new Response(null, { status: 404 });
  };
  expect(await syncArtwork(db, id("c"), gone)).toEqual({ stored: 0, missing: ARTWORK_PER_SYNC, failed: 0, waiting: 5 });
  expect(asked[0]).toContain((ARTWORK_PER_SYNC + 4).toString(16).padStart(32, "0"));
  asked.length = 0;
  expect(await syncArtwork(db, id("c"), gone)).toEqual({ stored: 0, missing: 5, failed: 0, waiting: 0 });
  expect(asked).toHaveLength(5);
});

test("stops asking when the server says to wait or keeps failing, and leaves the images wanted", async () => {
  using db = plays(6);
  let calls = 0;
  const limited = async () => new Response(null, { status: ++calls === 2 ? 429 : 404 });
  expect(await syncArtwork(db, id("c"), limited)).toEqual({ stored: 0, missing: 1, failed: 0, waiting: 5 });
  expect(calls).toBe(2);

  calls = 0;
  const down = async (): Promise<Response> => {
    calls++;
    throw new Error("connection refused");
  };
  expect(await syncArtwork(db, id("c"), down)).toEqual({ stored: 0, missing: 0, failed: 3, waiting: 5 });
  expect(calls).toBe(3);

  // Bytes that are not an image are a failed download, not stored artwork.
  const html = async () => new Response("<html>sign in</html>", { headers: { "Content-Type": "text/html" } });
  expect((await syncArtwork(db, id("c"), html)).failed).toBe(3);
  expect(db.query("SELECT COUNT(*) AS n FROM artwork WHERE status = 'stored'").get()).toEqual({ n: 0 });
});
