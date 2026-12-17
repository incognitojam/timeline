import { expect, jest, spyOn, test } from "bun:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { loadConfig } from "../config";
import { createContact, linkIdentityToContact, upsertIdentity } from "../db/queries";
import { getDb } from "../db/schema";
import { computeHash, getMediaStore, setMediaStoreOverride } from "../media/storage";
import { getSchedulerWorkerPath } from "../runtime-paths";
import { seed } from "../testing/seed";
import { setContactPhotoWorker } from "./contact-photos";
import { app } from "./index";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAIAAAAG+GGPAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGM4IaeBiRhoJAoABQwk651Wm3kAAAAASUVORK5CYII=",
  "base64",
);
const source = "https://cdn.discordapp.com/avatars/123/abc.png?size=128";
const phone = "phone:photo-phone";
const discord = "discord:photo-discord";

test("linked identities share a private worker-fetched photo until unlinked or hidden", async () => {
  const db = getDb();
  const { id, other, account, event } = seed(db, () => {
    const id = createContact(db, "Photo Example");
    const other = createContact(db, "No Photo Example");
    const account = upsertIdentity(db, { platform: "discord", platformId: "photo-discord", avatarUrl: source });
    upsertIdentity(db, { platform: "phone", platformId: "photo-phone" });
    linkIdentityToContact(db, "discord", "photo-discord", id);
    linkIdentityToContact(db, "phone", "photo-phone", id);
    const event = db.query(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, people, raw_data, conversation_id)
      VALUES ('phone', 'photo-message', 'test-account', 'sms:received', '2026-01-01T00:00:00Z', 'test', ?, '{}', 'photo-thread')
    `).run(JSON.stringify([phone])).lastInsertRowid;
    return { id, other, account, event };
  });

  // Workers do not inherit the test preload's isolated paths or network guard.
  const { TIMELINE_CONFIG, TIMELINE_DB_PATH, TIMELINE_ENV_FILE, TIMELINE_MEDIA_PATH } = process.env;
  const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(`
    import { parentPort, workerData } from "node:worker_threads";
    Object.assign(process.env, workerData.paths);
    globalThis.fetch = async url => {
      if (url !== workerData.source) throw new Error("Unexpected URL");
      return new Response(workerData.png, { headers: { "Content-Type": "image/png" } });
    };
    await import(workerData.scheduler);
    parentPort.postMessage("loaded");
  `)), { workerData: {
    paths: { TIMELINE_CONFIG, TIMELINE_DB_PATH, TIMELINE_ENV_FILE, TIMELINE_MEDIA_PATH },
    source, png, scheduler: getSchedulerWorkerPath(),
  } });
  const base = `/api/contacts/${id}`;
  const url = `${base}/photo`;
  const resolve = async () => (await (await app.request("/api/identities/resolve", {
    method: "POST", body: JSON.stringify({ identifiers: [phone, discord, `contact:${id}`] }),
  })).json()).resolved;
  try {
    expect(await once(worker, "message")).toEqual(["loaded"]);
    const config = await loadConfig();
    worker.postMessage({ type: "init", config: {
      ...config, scheduler: { ...config.scheduler, enabled: false }, inbox: { ...config.inbox, watch_enabled: false },
    } });
    expect(await once(worker, "message")).toEqual([{ type: "status", details: { status: "ready" } }]);
    setContactPhotoWorker(() => worker);
    const send = worker.postMessage.bind(worker);
    using requests = spyOn(worker, "postMessage");

    const { contacts } = await (await app.request("/api/contacts?search=Photo%20Example")).json();
    expect(contacts).toContainEqual(expect.objectContaining({ id, avatarUrl: url, eventCount: 1 }));
    expect(contacts).toContainEqual(expect.objectContaining({ id: other, avatarUrl: null }));
    const resolved = await resolve();
    for (const person of [phone, discord, `contact:${id}`]) expect(resolved[person].avatarUrl).toBe(url);
    const query = "?source=phone&conversationId=photo-thread";
    for (const path of [`/api/conversation${query}`, `/api/conversation/around${query}&eventId=${event}`]) {
      const page = await (await app.request(path)).json();
      expect(page.participants[phone].avatarUrl).toBe(url);
    }
    expect(await (await app.request(`${base}/photos`)).json()).toEqual({ photos: [] });
    expect(requests).not.toHaveBeenCalled();
    // Hold the request as if a sync occupied the worker. The HTTP wait expires,
    // but later requests should still join the same in-flight refresh.
    const queued = Promise.withResolvers<() => void>();
    requests.mockImplementationOnce((...args) => queued.resolve(() => send(...args)));
    jest.useFakeTimers();
    const cold = app.request(url);
    const deliver = await queued.promise;
    jest.advanceTimersByTime(2_000);
    expect((await cold).status).toBe(404);
    jest.advanceTimersByTime(60_000);
    const retry = Promise.all([app.request(url), app.request(url)]);
    deliver();
    const [photo, duplicate] = await retry;
    jest.useRealTimers();
    expect(photo.status).toBe(200);
    expect(photo.headers.get("cache-control")).toBe("private, no-store");
    expect(photo.headers.get("x-content-type-options")).toBe("nosniff");
    expect(photo.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await photo.arrayBuffer())).toEqual(png);
    expect(duplicate.status).toBe(200);
    expect((await app.request(`${url}?identity=${account}`)).status).toBe(200);
    expect(requests).toHaveBeenCalledTimes(1);
    const { photos } = await (await app.request(`${base}/photos`)).json();
    expect(photos).toEqual([{ id: expect.any(Number), platform: "discord", observedAt: expect.any(String) }]);
    const exact = `${base}/photos/${photos[0].id}`;
    expect(Buffer.from(await (await app.request(exact)).arrayBuffer())).toEqual(png);
    const hash = computeHash(png);
    for (const path of [
      `/api/contacts/${other}/photos/${photos[0].id}`, `/api/contacts/${other}/photo?identity=${account}`,
      `${exact}x`, `${url}?identity=bad`, `/api/media/contact-photos/${hash}.png`,
      `/api/media/%2e%2fcontact-photos/${hash}.png`, `/api/media/by-hash/${hash.slice(0, 2)}/${hash}.png`,
    ]) expect((await app.request(path)).status).toBe(404);

    const store = await getMediaStore();
    setMediaStoreOverride(store);
    using read = spyOn(store, "readFile").mockResolvedValue(null);
    using restore = spyOn(store, "restoreFromRemote").mockImplementation(async (path, key) => {
      expect(key).toBe(hash);
      return { absolutePath: path, content: Uint8Array.from(png).buffer, fileSize: png.length };
    });
    expect((await app.request(exact)).status).toBe(200);
    expect(restore).toHaveBeenCalledTimes(1);
    restore.mockImplementationOnce(async () => {
      db.query("UPDATE contacts SET hidden = 1 WHERE id = ?").run(id);
      return { absolutePath: "photo.png", content: Uint8Array.from(png).buffer, fileSize: png.length };
    });
    expect((await app.request(exact)).status).toBe(404);
    expect((await resolve())[discord].avatarUrl).toBeNull();
    for (const path of [url, `${base}/photos`, exact]) expect((await app.request(path)).status).toBe(404);
    expect(read).toHaveBeenCalledTimes(2);

    db.query("UPDATE contacts SET hidden = 0 WHERE id = ?").run(id);
    db.query("UPDATE identities SET contact_id = NULL WHERE id = ?").run(account);
    expect((await app.request(exact)).status).toBe(404);
    expect((await app.request(url)).status).toBe(404);
    expect((await resolve())[discord].avatarUrl).toBe(source);
    expect((await resolve())[phone].avatarUrl).toBeNull();
    expect(requests).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
    setMediaStoreOverride(null);
    setContactPhotoWorker(() => null);
    await worker.terminate();
    seed(db, () => {
      db.query("DELETE FROM events WHERE id = ?").run(event);
      db.query("DELETE FROM contact_photos WHERE identity_id = ?").run(account);
      db.query("DELETE FROM identities WHERE id = ? OR contact_id = ?").run(account, id);
      db.query("DELETE FROM contacts WHERE id IN (?, ?)").run(id, other);
    });
    db.close();
  }
});
