import type { Database } from "bun:sqlite";
import { getCache, setCache } from "../db/cache";
import { pickBestAvatar } from "../db/contacts";
import { LocalWorkGate, runLocalWork } from "../jobs/local-work";
import type { ContactPhotoSummary } from "../shared/types";
import { CONTACT_PHOTO_SOURCES } from "./contact-photo-sources";
import { computeHash, storeFile } from "./storage";

export const CONTACT_PHOTO_SOURCE = "contact-photos";
const MAX_BYTES = 4 * 1024 * 1024;
const HOUR = 60 * 60 * 1000;

export interface ContactPhoto extends ContactPhotoSummary {
  content_hash: string;
  storage_path: string;
  mime_type: string;
}

type Source = { id: number; platform: string; avatar_url: string };

function supported({ platform, avatar_url: url }: Source) {
  return url.length <= 512 && CONTACT_PHOTO_SOURCES.some(source =>
    source.platform === platform && url.startsWith(source.prefix) && source.suffix.test(url.slice(source.prefix.length)));
}

function sourceFor(db: Database, contactId: number, identityId?: number) {
  const sources = db.query<Source, [number, number | null, number | null]>(`
    SELECT i.id, i.platform, i.avatar_url FROM identities i JOIN contacts c ON c.id = i.contact_id
    WHERE c.id = ? AND c.hidden = 0 AND i.avatar_url IS NOT NULL AND (? IS NULL OR i.id = ?)
    ORDER BY i.id
  `).all(contactId, identityId ?? null, identityId ?? null).filter(supported);
  const url = pickBestAvatar(sources);
  return sources.find(source => source.avatar_url === url);
}

const photos = `
  SELECT p.id, i.platform, p.observed_at AS observedAt, p.content_hash, p.storage_path, p.mime_type
  FROM contacts c JOIN identities i ON i.contact_id = c.id JOIN contact_photos p ON p.identity_id = i.id
  WHERE c.id = ? AND c.hidden = 0`;

export function listContactPhotos(db: Database, contactId: number): ContactPhoto[] {
  return db.query<ContactPhoto, [number]>(`${photos} ORDER BY p.observed_at DESC, p.id DESC`).all(contactId);
}

export function getContactPhoto(db: Database, contactId: number, photoId?: number, identityId?: number): ContactPhoto | null {
  if (photoId !== undefined) {
    return db.query<ContactPhoto, (number | null)[]>(`${photos} AND p.id = ? AND (? IS NULL OR i.id = ?)`)
      .get(contactId, photoId, identityId ?? null, identityId ?? null);
  }
  if (identityId !== undefined) {
    return db.query<ContactPhoto, [number, number]>(`${photos} AND i.id = ? ORDER BY p.id DESC LIMIT 1`)
      .get(contactId, identityId);
  }
  const preferred = sourceFor(db, contactId);
  return db.query<ContactPhoto, [number, number | null]>(`${photos} ORDER BY (i.id = ?) DESC, p.id DESC LIMIT 1`)
    .get(contactId, preferred?.id ?? null);
}

function dueSource(db: Database, contactId: number, identityId?: number) {
  const source = sourceFor(db, contactId, identityId);
  if (!source) return;
  const key = `contact-photo:${source.id}`;
  const urlHash = computeHash(Buffer.from(source.avatar_url));
  const last = getCache<{ urlHash: string; nextCheck: number }>(db, key)?.value;
  if (last?.urlHash === urlHash && last.nextCheck > Date.now()) return;
  return { ...source, key, urlHash };
}

export function needsContactPhotoRefresh(db: Database, contactId: number, identityId?: number): boolean {
  return !!dueSource(db, contactId, identityId);
}

export function isContactPhotoMime(mime: string) {
  return ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime);
}

async function readPhoto(response: Response) {
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (response.status !== 200 || !response.body || !mime || !isContactPhotoMime(mime)
      || Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    if ((length += chunk.length) > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  if (!length) return null;
  const content = Buffer.concat(chunks);
  const image = new Bun.Image(content, { maxPixels: 4096 * 4096 });
  const { format } = await image.metadata();
  if (`image/${format}` !== mime) return null;
  // Header parsing alone accepts truncated images. Check a decode, preserving the original bytes.
  await image.resize(1, 1).png().bytes();
  return { content, mime, format };
}

// Bound concurrent CDN requests. Requests for the same contact share a lane and
// re-check freshness when they reach the front, including per-identity requests.
const lanes = Array.from({ length: 4 }, () => new LocalWorkGate());

export async function refreshContactPhoto(
  db: Database, contactId: number, localWork: LocalWorkGate | undefined, signal: AbortSignal, identityId?: number,
): Promise<void> {
  await lanes[contactId % lanes.length].run(async () => {
    const source = await runLocalWork(localWork, signal, () => dueSource(db, contactId, identityId));
    if (!source) return;
    const stillCurrent = () => {
      const current = sourceFor(db, contactId, identityId);
      return current?.id === source.id && current.avatar_url === source.avatar_url;
    };

    const backOff = (retryAfter = "") => runLocalWork(localWork, signal, () => {
      if (!stillCurrent()) return;
      const now = Date.now();
      const retryAt = /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
      const nextCheck = Number.isFinite(retryAt) ? Math.max(now + HOUR, retryAt) : now + HOUR;
      setCache(db, source.key, { urlHash: source.urlHash, nextCheck });
    });

    // External URLs and fetch errors can contain private identifiers.
    const response = await fetch(source.avatar_url, {
      redirect: "error", credentials: "omit", signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    }).catch(() => null);
    const photo = response && await readPhoto(response).catch(() => null);
    if (!photo) return backOff(response?.headers.get("retry-after")?.trim());
    const observedAt = new Date().toISOString();
    if (!await runLocalWork(localWork, signal, stillCurrent)) return;
    const hash = computeHash(photo.content);
    const file = await storeFile({
      source: CONTACT_PHOTO_SOURCE, relativePath: `${hash}.${photo.format}`, hash, content: photo.content,
    }).catch(async () => {
      await backOff();
      throw new Error("Could not store contact photo");
    });

    await runLocalWork(localWork, signal, db.transaction(() => {
      if (!stillCurrent()) return;
      const previous = db.query<{ content_hash: string }, [number]>(
        "SELECT content_hash FROM contact_photos WHERE identity_id = ? ORDER BY id DESC LIMIT 1",
      ).get(source.id);
      if (previous?.content_hash !== hash) {
        db.query(`INSERT INTO contact_photos (identity_id, observed_at, content_hash, storage_path, mime_type, file_size)
                  VALUES (?, ?, ?, ?, ?, ?)`).run(source.id, observedAt, hash, file.storagePath, photo.mime, file.fileSize);
      }
      setCache(db, source.key, { urlHash: source.urlHash, nextCheck: Date.now() + 24 * HOUR });
    }));
  }, signal);
}
