import { expect, test } from "bun:test";
import sharp from "sharp";
import { Database } from "../../db/sqlite";
import { getDb, initDb } from "../../db/schema";
import { runSourceOnce } from "../../sync/once";
import { ITEMS_PER_SYNC, syncArtwork } from "./artwork";

const user = "9".repeat(32);
const serverId = "B".repeat(32);
const account = serverId + "/" + user;
const item = (i: number) => i.toString(16).padStart(32, "0");

test("artwork sync rechecks older plays against current users and libraries and keeps usable images once", async () => {
  using db = getDb();
  initDb(db);
  const library = "8".repeat(32);
  const asked: string[] = [];
  const images: string[] = [];
  const image = await sharp({ create: { width: 32, height: 18, channels: 3, background: "#124385" } }).png().toBuffer();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      expect(req.headers.get("Authorization")).toBe('MediaBrowser Token="synthetic"');
      expect(url.href).not.toContain("synthetic");
      if (url.pathname === "/base/System/Info/Public") return Response.json({ Id: serverId });
      if (url.pathname.endsWith("submit_custom_query")) {
        const { CustomQueryString } = await req.json();
        expect(CustomQueryString).toContain(`UserId='${user}'`);
        return Response.json({ results: [] });
      }
      if (url.pathname === "/base/Items") {
        expect(url.searchParams.get("userId")).toBe(user);
        const ids = url.searchParams.get("ids")!.split(",");
        asked.push(...ids);
        return Response.json({ Items: ids.map(Id => ({
          Id, ImageTags: { Primary: "still" }, BackdropImageTags: ["wide"],
        })) });
      }
      if (url.pathname.endsWith("/Ancestors")) {
        expect(url.searchParams.get("userId")).toBe(user);
        return Response.json(url.pathname.includes(item(3)) ? [] : [{ Id: library }]);
      }
      images.push(url.pathname);
      if (url.pathname.includes(item(4))) return new Response("missing", { status: 404 });
      if (url.pathname.includes(item(5))) return new Response("not an image");
      return new Response(image);
    },
  });
  const token = process.env.JELLYFIN_TOKEN;
  process.env.JELLYFIN_TOKEN = "synthetic";
  try {
    db.transaction(() => {
      for (let i = 1; i <= 8; i++) {
        db.run(`INSERT INTO events (source,source_account,type,timestamp,raw_data,import_batch,duration_ms,source_deleted_observed_at)
          VALUES ('jellyfin',?,?,?,?,'artwork-test',?,?)`, [
          i === 6 ? serverId + "/" + "7".repeat(32) : account, i === 1 ? "jellyfin:episode" : "jellyfin:movie",
          `2026-01-0${i}T10:00:00Z`, JSON.stringify({ session: { ItemId: item(i) } }),
          i === 7 ? 1000 : 60000, i === 8 ? "2026-01-10" : null,
        ]);
      }
    })();
    const run = async (libraries: string[] | null = [library]) => {
      const { result } = await runSourceOnce("jellyfin", {
        config: { users: [user], ...(libraries ? { libraries } : {}), url: server.url.href + "base", timezone: "UTC" },
      });
      expect(result?.success).toBe(true);
      return result?.metadata?.artwork;
    };
    expect(await run()).toEqual({ stored: 2, missing: 2, failed: 1 });
    expect(asked).toEqual([5, 4, 3, 2, 1].map(item));
    expect(images).toEqual([5, 4, 2, 1].map(i => `/base/Items/${item(i)}/Images/${i === 1 ? "Primary" : "Backdrop"}`));
    asked.length = images.length = 0;
    expect(await run()).toEqual({ stored: 0, missing: 0, failed: 0 });
    expect(asked).toEqual([]);
    expect(await run(null)).toEqual({ stored: 1, missing: 1, failed: 0 });
    expect(images).toEqual([4, 3].map(i => `/base/Items/${item(i)}/Images/Backdrop`));
    db.run("UPDATE jellyfin_artwork SET checked_at=0, storage_path='jellyfin/artwork/absent.webp' WHERE account=? AND item_id=?",
      [account.toLowerCase(), item(3)]);
    images.length = 0;
    expect(await run(null)).toEqual({ stored: 1, missing: 0, failed: 0 });
    expect(images).toEqual([`/base/Items/${item(3)}/Images/Backdrop`]);
  } finally {
    db.run("DELETE FROM events WHERE import_batch='artwork-test'");
    db.run("DELETE FROM jellyfin_artwork WHERE account=?", [account.toLowerCase()]);
    if (token === undefined) delete process.env.JELLYFIN_TOKEN;
    else process.env.JELLYFIN_TOKEN = token;
    await server.stop(true);
  }
});

test("fills back to older items across syncs, deduplicates sittings and stops on throttling", async () => {
  using db = new Database(":memory:");
  initDb(db);
  const ids = Array.from({ length: ITEMS_PER_SYNC + 2 }, (_, i) => item(i));
  for (const [i, id] of [...ids, ids.at(-1)].entries()) {
    db.run(`INSERT INTO events (source,source_account,type,timestamp,raw_data)
      VALUES ('jellyfin',?,'jellyfin:episode',?,?)`, [
      account.toLowerCase(), new Date(Date.UTC(2026, 0, i + 1)).toISOString(), JSON.stringify({ start: { ItemId: id } }),
    ]);
  }
  const asked: string[] = [];
  const run = (status: number) => syncArtwork(db, serverId, [user],
    async (_, keys) => new Map(keys.map(key => [key, { ImageTags: { Primary: "still" } }])),
    async path => {
      asked.push(path.split("/")[2]);
      return new Response(null, { status });
    },
  );
  expect((await run(429)).failed).toBe(1);
  expect((await run(503)).failed).toBe(1);
  expect(asked).toEqual(ids.slice(-2).reverse());
  asked.length = 0;
  await run(404);
  expect(asked).toEqual(ids.slice(0, -2).reverse());
  asked.length = 0;
  db.run("UPDATE jellyfin_artwork SET checked_at=0 WHERE status='failed'");
  await run(404);
  expect(asked).toEqual(ids.slice(-2).reverse());
});

test("one account's metadata failure does not block others, but storage failures stop sync", async () => {
  using db = new Database(":memory:");
  initDb(db);
  const other = "7".repeat(32);
  for (const viewer of [user, other]) {
    db.run(`INSERT INTO events (source,source_account,type,timestamp,raw_data)
      VALUES ('jellyfin',?,'jellyfin:movie',?,?)`, [
      serverId + "/" + viewer, viewer === user ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z", JSON.stringify({ session: { ItemId: item(1) } }),
    ]);
  }
  const image = await sharp({ create: { width: 32, height: 18, channels: 3, background: "#432" } }).png().toBuffer();
  const run = () => syncArtwork(db, serverId, [user, other], async viewer => {
    if (viewer === user) throw new Error("Unreachable");
    return new Map([[item(1), { BackdropImageTags: ["wide"] }]]);
  }, async () => new Response(image));
  expect(await run()).toEqual({ stored: 1, missing: 0, failed: 1 });
  db.run("UPDATE jellyfin_artwork SET status='failed', checked_at=0");
  db.run(`CREATE TRIGGER reject_storage BEFORE INSERT ON jellyfin_artwork WHEN NEW.status='stored'
    BEGIN SELECT RAISE(ABORT, 'synthetic database error'); END`);
  await expect(run()).rejects.toThrow("Could not save Jellyfin artwork");
});
