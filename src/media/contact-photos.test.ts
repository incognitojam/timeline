import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContact, updateContact } from "../db/contacts";
import { CONTACT_AVATAR_SQL, linkIdentityToContact, unlinkIdentity, upsertIdentity } from "../db/identities";
import { initDb } from "../db/schema";
import { Database } from "../db/sqlite";
import { LocalWorkGate } from "../jobs/local-work";
import { getContactPhoto, listContactPhotos, needsContactPhotoRefresh, refreshContactPhoto } from "./contact-photos";
import { evictMedia } from "./eviction";
import { computeHash, LocalMediaStore, readOrRestore, setMediaStoreOverride, WriteThroughMediaStore } from "./storage";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAIAAAAG+GGPAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGM4IaeBiRhoJAoABQwk651Wm3kAAAAASUVORK5CYII=",
  "base64",
);
const discord = "https://cdn.discordapp.com/avatars/123/abc.png?size=128";
const github = "https://avatars.githubusercontent.com/u/42?v=4";
const image = (body: Uint8Array = png, mime = "image/png") => new Response(Buffer.from(body), { headers: { "content-type": mime } });
const gate = new LocalWorkGate();
const signal = new AbortController().signal;
let db: Database;
let contact: number;
let identity: number;
let local: LocalMediaStore;
const change = (avatarUrl: string) => upsertIdentity(db, { platform: "discord", platformId: "123", avatarUrl });
const refresh = (id?: number) => refreshContactPhoto(db, contact, gate, signal, id);

beforeEach(() => {
  db = new Database(":memory:");
  initDb(db);
  contact = createContact(db, "Alice");
  identity = change(discord);
  linkIdentityToContact(db, "discord", "123", contact);
  local = new LocalMediaStore(mkdtempSync(join(tmpdir(), "contact-photos-")));
  setMediaStoreOverride(local);
});

afterEach(() => {
  db.close();
  setMediaStoreOverride(null);
  setSystemTime();
});

test("records changed bytes, including a return to a previous image, and restores evicted history", async () => {
  const blobs = new Map<string, Buffer>();
  const remote = {
    async put(hash: string, bytes: Uint8Array) { blobs.set(hash, Buffer.from(bytes)); },
    async get(hash: string) { return blobs.get(hash) ?? null; },
    async has(hash: string) { return blobs.has(hash); },
    async presentHashes() { return new Set(blobs.keys()); },
  };
  const store = new WriteThroughMediaStore(local, remote);
  setMediaStoreOverride(store);
  const jpeg = await new Bun.Image(png).jpeg().bytes();
  using fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(image()).mockResolvedValueOnce(image())
    .mockResolvedValueOnce(image(jpeg, "image/jpeg")).mockResolvedValueOnce(image());

  const first = "2026-01-01T12:00:00.000Z";
  setSystemTime(new Date(first));
  await Promise.all([refresh(), refresh(identity), refresh()]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(discord, expect.objectContaining({ redirect: "error", credentials: "omit" }));
  expect(needsContactPhotoRefresh(db, contact)).toBe(false);

  setSystemTime(new Date("2026-01-01T13:00:00Z"));
  change(discord.replace("abc", "def"));
  expect(needsContactPhotoRefresh(db, contact)).toBe(true);
  await refresh();
  expect(listContactPhotos(db, contact)).toMatchObject([{ observedAt: first, platform: "discord" }]);
  setSystemTime(new Date("2026-01-02T14:00:00Z"));
  await refresh();
  setSystemTime(new Date("2026-01-03T15:00:00Z"));
  await refresh();

  const history = listContactPhotos(db, contact);
  expect(history.map(p => p.content_hash)).toEqual([computeHash(png), computeHash(jpeg), computeHash(png)]);
  expect(history[0].storage_path).toBe(history[2].storage_path);
  expect(getContactPhoto(db, contact)).toEqual(history[0]);
  expect(getContactPhoto(db, contact, history[1].id)).toEqual(history[1]);
  expect((await evictMedia(db, local, remote, 0, { dryRun: false })).evicted).toBe(2);
  expect(await local.readFile(history[1].storage_path)).toBeNull();
  const restored = await readOrRestore(store, history[1].storage_path, () => history[1].content_hash);
  expect(Buffer.from(restored!.content)).toEqual(Buffer.from(jpeg));
});

test("uses stable platform priority and follows the identity across unlink, relink and hiding", async () => {
  const git = upsertIdentity(db, { platform: "github", platformId: "alice", avatarUrl: github });
  linkIdentityToContact(db, "github", "alice", contact);
  upsertIdentity(db, { platform: "discord", platformId: "456", avatarUrl: discord.replace("123", "456") });
  linkIdentityToContact(db, "discord", "456", contact);
  using fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(image()).mockResolvedValueOnce(image());
  await refresh();
  await refresh(git);
  expect(fetch.mock.calls.map(call => call[0])).toEqual([discord, github]);
  const preferred = getContactPhoto(db, contact)!;
  expect(preferred.platform).toBe("discord");
  expect(getContactPhoto(db, contact, undefined, git)?.platform).toBe("github");
  expect(getContactPhoto(db, contact, preferred.id, git)).toBeNull();

  unlinkIdentity(db, "discord", "123");
  expect(listContactPhotos(db, contact).map(p => p.platform)).toEqual(["github"]);
  expect(getContactPhoto(db, contact, preferred.id)).toBeNull();
  const other = createContact(db, "Bob");
  linkIdentityToContact(db, "discord", "123", other);
  expect(getContactPhoto(db, other)).toEqual(preferred);
  updateContact(db, other, { hidden: true });
  expect(listContactPhotos(db, other)).toEqual([]);
  expect(getContactPhoto(db, other, preferred.id)).toBeNull();
  change(discord.replace("abc", "aaa"));
  expect(needsContactPhotoRefresh(db, other)).toBe(false);
  expect(needsContactPhotoRefresh(db, contact, identity)).toBe(false);
});

test("rejects untrusted addresses before fetching and selects a supported alternative", async () => {
  using fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(image());
  for (const url of [
    discord.replace("https:", "http:"), discord.replace(".com", ".com.example.org"),
    discord.replace("cdn.", "user@cdn."), discord.replace(".com", ".com:8443"),
    discord.replace("avatars", "files"), discord.replace("size=128", "token=example"), github,
  ]) {
    change(url);
    await refresh();
  }
  expect(fetch).not.toHaveBeenCalled();
  upsertIdentity(db, { platform: "github", platformId: "alice", avatarUrl: github });
  linkIdentityToContact(db, "github", "alice", contact);
  await refresh();
  expect(getContactPhoto(db, contact)?.platform).toBe("github");
});

test("offers a photo for supported sources and keeps saved photos when the source changes hosts", async () => {
  const projected = db.query<{ url: string | null }, [number]>(
    `SELECT ${CONTACT_AVATAR_SQL} AS url FROM contacts c WHERE c.id = ?`,
  );
  const localUrl = `/api/contacts/${contact}/photo`;
  for (const [platform, avatarUrl] of [
    ["discord", discord],
    ["github", github],
    ["spotify", "https://i.scdn.co/image/abcdef"],
    ["steam", "https://avatars.fastly.steamstatic.com/abc_full.jpg"],
  ] as const) {
    db.query("UPDATE identities SET platform = ?, avatar_url = ? WHERE id = ?").run(platform, avatarUrl, identity);
    expect(projected.get(contact)?.url).toBe(localUrl);
    expect(needsContactPhotoRefresh(db, contact)).toBe(true);
    db.query("UPDATE identities SET avatar_url = ? WHERE id = ?").run("https://example.com/picture.png", identity);
    expect(projected.get(contact)?.url).toBeNull();
    expect(needsContactPhotoRefresh(db, contact)).toBe(false);
  }
  using fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(image());
  change(discord);
  linkIdentityToContact(db, "discord", "123", contact);
  await refresh();
  change("https://example.com/picture.png");
  expect(projected.get(contact)?.url).toBe(localUrl);
  expect(needsContactPhotoRefresh(db, contact)).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("keeps the last good photo and backs off on fetch failures and invalid or oversized responses", async () => {
  using fetch = spyOn(globalThis, "fetch").mockResolvedValueOnce(image())
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 302 }))
    .mockResolvedValueOnce(image(png, "image/jpeg"))
    .mockResolvedValueOnce(image(Buffer.from("<svg/>"), "image/svg+xml"))
    .mockResolvedValueOnce(image(png.subarray(0, 36)))
    .mockResolvedValueOnce(image(Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)])));
  await refresh();
  const original = getContactPhoto(db, contact)!;
  change(discord.replace("abc", "def"));
  for (let i = 0; i < 6; i++) {
    expect(needsContactPhotoRefresh(db, contact)).toBe(true);
    await refresh();
    expect(getContactPhoto(db, contact)).toEqual(original);
    expect(needsContactPhotoRefresh(db, contact)).toBe(false);
    setSystemTime(new Date(Date.now() + 61 * 60_000));
  }
  expect(fetch).toHaveBeenCalledTimes(7);
  expect(listContactPhotos(db, contact)).toEqual([original]);
});

test("releases the database gate during fetch and discards a stale result", async () => {
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<Response>();
  using fetch = spyOn(globalThis, "fetch").mockImplementation((async () => {
    started.resolve();
    return result.promise;
  }) as unknown as typeof globalThis.fetch);
  const request = refresh();
  await started.promise;
  await gate.run(() => change(discord.replace("abc", "fff")));
  result.resolve(image());
  await request;
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(listContactPhotos(db, contact)).toEqual([]);
  expect(needsContactPhotoRefresh(db, contact)).toBe(true);
});

test("respects a longer CDN cooldown and backs off if saving the image fails", async () => {
  using fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "7200" } }))
    .mockResolvedValueOnce(image());
  await refresh();
  setSystemTime(new Date(Date.now() + 90 * 60_000));
  await refresh();
  expect(fetch).toHaveBeenCalledTimes(1);
  setSystemTime(new Date(Date.now() + 31 * 60_000));
  using write = spyOn(local, "storeFile").mockRejectedValueOnce(new Error("disk full"));
  await expect(refresh()).rejects.toThrow("Could not store contact photo");
  expect(write).toHaveBeenCalledTimes(1);
  expect(needsContactPhotoRefresh(db, contact)).toBe(false);
  expect(listContactPhotos(db, contact)).toEqual([]);
});
