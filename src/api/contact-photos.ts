import { MessageChannel, type Worker } from "node:worker_threads";
import type { Database } from "bun:sqlite";
import { Hono, type Context } from "hono";
import {
  getContactPhoto,
  isContactPhotoMime,
  listContactPhotos,
  needsContactPhotoRefresh,
  refreshContactPhoto,
} from "../media/contact-photos";
import { getMediaStore, readOrRestore } from "../media/storage";
import type { ContactPhotoSummary } from "../shared/types";
import { isDatabaseInitializedByService } from "./service-control";

let scheduler: () => Worker | null = () => null;

export function setContactPhotoWorker(getWorker: typeof scheduler) {
  scheduler = getWorker;
}

const REFRESH_TIMEOUT_MS = 120_000;
const COLD_WAIT_MS = 2_000;

async function refresh(db: Database, contactId: number, identityId?: number) {
  const worker = scheduler();
  if (!worker) {
    // The standalone API owns its DB. A restarting service worker still owns its writes.
    if (!isDatabaseInitializedByService()) {
      await refreshContactPhoto(db, contactId, undefined, AbortSignal.timeout(REFRESH_TIMEOUT_MS), identityId);
    }
    return;
  }

  const { port1, port2 } = new MessageChannel();
  const deadline = Date.now() + REFRESH_TIMEOUT_MS;
  let timeout: ReturnType<typeof setTimeout>;
  await new Promise<void>((resolve, reject) => {
    timeout = setTimeout(reject, REFRESH_TIMEOUT_MS);
    port1.once("message", resolve);
    port1.once("close", resolve);
    worker.postMessage({ type: "contact-photo", contactId, identityId, deadline, port: port2 }, [port2]);
  }).finally(() => {
    clearTimeout(timeout);
    port1.close();
  });
}

function positiveId(value: string) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export function contactPhotoRoutes(db: Database) {
  const routes = new Hono();
  const pending = new Map<string, Promise<void>>();

  function requestRefresh(contactId: number, identityId?: number) {
    const key = `${contactId}:${identityId ?? ""}`;
    const existing = pending.get(key);
    if (existing) return existing;
    if (pending.size >= 64 || !needsContactPhotoRefresh(db, contactId, identityId)) return;
    const task = refresh(db, contactId, identityId)
      .catch(() => console.warn("Contact photo refresh unavailable"))
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  routes.get("/api/contacts/:id/photos", c => {
    c.header("Cache-Control", "private, no-store");
    const id = positiveId(c.req.param("id"));
    if (!id || !db.query("SELECT 1 FROM contacts WHERE id = ? AND hidden = 0").get(id)) return c.notFound();
    const photos: ContactPhotoSummary[] = listContactPhotos(db, id).map(({ id, platform, observedAt }) => ({
      id, platform, observedAt,
    }));
    return c.json({ photos });
  });

  async function image(c: Context) {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Content-Type-Options", "nosniff");
    const contactId = positiveId(c.req.param("id") ?? "");
    const observation = c.req.param("photoId");
    const photoId = observation === undefined ? undefined : positiveId(observation);
    const identity = c.req.query("identity");
    const identityId = identity === undefined ? undefined : positiveId(identity);
    if (!contactId || photoId === null || identityId === null || (photoId && identityId)) return c.notFound();

    let photo = getContactPhoto(db, contactId, photoId, identityId);
    if (!photoId) {
      const task = requestRefresh(contactId, identityId);
      if (!photo && task) {
        // A long sync can hold the worker's gate. Keep the shared refresh running
        // for the next visit even when this request falls back to initials.
        let timer: ReturnType<typeof setTimeout>;
        await Promise.race([
          task,
          new Promise<void>(resolve => { timer = setTimeout(resolve, COLD_WAIT_MS); }),
        ]).finally(() => clearTimeout(timer));
        photo = getContactPhoto(db, contactId, undefined, identityId);
      }
    }
    if (!photo || !isContactPhotoMime(photo.mime_type)) return c.notFound();

    const { storage_path, content_hash, mime_type } = photo;
    try {
      const file = await readOrRestore(await getMediaStore(), storage_path, () => content_hash);
      // The contact may have been hidden or the identity unlinked during a restore.
      if (!file || !getContactPhoto(db, contactId, photo.id, identityId)) return c.notFound();
      c.header("Content-Type", mime_type);
      return c.body(file.content);
    } catch {
      return c.notFound();
    }
  }

  routes.get("/api/contacts/:id/photo", image);
  routes.get("/api/contacts/:id/photos/:photoId", image);
  return routes;
}
