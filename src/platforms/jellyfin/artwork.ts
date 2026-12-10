import type { Database } from "../../db/sqlite";
import type { QueryExecutor } from "../../db/pool";
import { type ArtworkKey, markArtwork, storeArtwork, UnusableArtwork } from "../../media/artwork";
import type { EventArtwork } from "../../shared/artwork";
import { compact, guidPattern } from "./ids";
import { jellyfinMeta } from "./meta";

/** The most images one sync asks for. The rest wait for later syncs, the latest plays first. */
export const ARTWORK_PER_SYNC = 200;
/** A sync stops asking after this many failures in a row; what failed goes to the back of the next sync's queue. */
const FAILURES_BEFORE_STOPPING = 3;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** An image the server didn't have is asked for again after this long, in case it was only briefly absent. */
const MISSING_RETRY_MS = 30 * 86_400_000;

const KINDS = { Primary: "primary", Backdrop: "backdrop" } as const;
type ImageType = keyof typeof KINDS;

interface ImageRef {
  /** The item the image belongs to, as a compact ID: the play's own item or a parent of it. */
  owner: string;
  type: ImageType;
  /** Jellyfin's tag for the image, or null when the play's stored item carries no tags. */
  version: string | null;
}

interface StoredItem {
  SeriesId?: unknown;
  ImageTags?: unknown;
  BackdropImageTags?: unknown;
  ParentBackdropItemId?: unknown;
  ParentBackdropImageTags?: unknown;
}

interface StoredPlay {
  session?: { ItemId?: unknown };
  start?: { ItemId?: unknown; item?: StoredItem | null };
  stop?: { item?: StoredItem | null } | null;
  item?: StoredItem | null;
}

interface Play {
  type: string;
  raw_data: string;
}

// Stored values end up in request and storage paths, so nothing is trusted to be the shape Jellyfin documents.
const guid = (value: unknown) => (typeof value === "string" && guidPattern.test(value) ? compact(value) : null);
// Jellyfin's own server IDs are GUIDs; the seed's is a plain word.
const serverKey = (value: unknown) => (typeof value === "string" && /^[a-z0-9]+$/i.test(value) ? value.toLowerCase() : null);
const text = (value: unknown) => (typeof value === "string" && value ? value : null);
const first = (value: unknown) => (Array.isArray(value) ? text(value[0]) : null);

/**
 * The images that show a play, best first. An episode is shown by its own
 * still, with a backdrop behind it for when there is none: its own, or the
 * nearest parent's that has one, usually the series'. A film is shown by its
 * backdrop, or its poster when it has none.
 */
function playImages(play: Play): ImageRef[] {
  const raw = JSON.parse(play.raw_data) as StoredPlay;
  const own = guid(raw.session?.ItemId ?? raw.start?.ItemId);
  if (!own) return [];
  const episode = play.type === "jellyfin:episode";
  const item = raw.item ?? raw.start?.item ?? raw.stop?.item ?? null;

  if (item && (item.ImageTags !== undefined || item.BackdropImageTags !== undefined)) {
    const still = text((item.ImageTags as Record<string, unknown> | null)?.Primary);
    const primary: ImageRef[] = still ? [{ owner: own, type: "Primary", version: still }] : [];
    const backdropTag = first(item.BackdropImageTags);
    const parent = guid(item.ParentBackdropItemId);
    const parentTag = first(item.ParentBackdropImageTags);
    const backdrop: ImageRef[] = backdropTag
      ? [{ owner: own, type: "Backdrop", version: backdropTag }]
      : episode && parent && parentTag
        ? [{ owner: parent, type: "Backdrop", version: parentTag }]
        : [];
    if (episode) return [...primary, ...backdrop];
    return backdrop.length ? backdrop : primary;
  }

  // No tags: an activity-log play, whose item snapshot has none, or a play last written by a build that
  // stored none. Its images are known only by where Jellyfin would keep them.
  const series = guid(item?.SeriesId);
  if (episode)
    return [
      { owner: own, type: "Primary", version: null },
      ...(series ? [{ owner: series, type: "Backdrop" as const, version: null }] : []),
    ];
  if (play.type === "jellyfin:movie")
    return [
      { owner: own, type: "Backdrop", version: null },
      { owner: own, type: "Primary", version: null },
    ];
  return [];
}

/**
 * Whether a sync asks Jellyfin for a play's untagged images. Only an
 * activity-log play's: a plugin play without tags is one whose item the server
 * no longer has, so asking would only be refused.
 */
const fetchUntagged = (play: Play) => (JSON.parse(play.raw_data) as StoredPlay).start !== undefined;

interface Known {
  version: string;
  status: "stored" | "missing" | "failed";
  fetchedAt: number;
}

interface Request extends ImageRef {
  /** 0 for an image never asked for; failed and long-missing ones come after, the longest untried first. */
  rank: number;
  triedAt: number;
}

/** Whether to ask for an image given what earlier syncs recorded for its item and kind, and when in the queue. */
function request(image: ImageRef, known: Known[], now: number): Request | null {
  // An untagged image is fetched once: without a tag there is no telling that it changed.
  const row = image.version === null ? known[0] : known.find((each) => each.version === image.version);
  if (!row) return { ...image, rank: 0, triedAt: 0 };
  if (row.status === "failed") return { ...image, rank: 1, triedAt: row.fetchedAt };
  if (row.status === "missing" && image.version !== null && now - row.fetchedAt > MISSING_RETRY_MS)
    return { ...image, rank: 2, triedAt: row.fetchedAt };
  return null;
}

/** The images to ask the server for, in order: those its plays call for that are not already answered. */
function pending(db: Database, server: string, now: number): Request[] {
  const plays = db
    .query<Play, [string]>(
      `SELECT type, raw_data FROM events
       WHERE source = 'jellyfin' AND lower(source_account) LIKE ? || '/%'
       ORDER BY timestamp DESC`,
    )
    .all(server);
  // One version per item and kind, from the latest play that names one: older plays can hold older tags.
  const wanted = new Map<string, ImageRef>();
  for (const play of plays) {
    const untagged = fetchUntagged(play);
    for (const image of playImages(play)) {
      if (image.version === null && !untagged) continue;
      const key = `${image.owner}/${KINDS[image.type]}`;
      const current = wanted.get(key);
      if (!current || (current.version === null && image.version !== null)) wanted.set(key, image);
    }
  }
  const known = new Map<string, Known[]>();
  const rows = db
    .query<{ key: string; version: string; status: Known["status"]; fetched_at: string }, [number, string, string]>(
      // The server's keys: everything from "<server>/" up to "<server>0", "0" being the character after "/".
      `SELECT substr(item_key, ?) || '/' || kind AS key, version, status, fetched_at FROM artwork
       WHERE source = 'jellyfin' AND item_key >= ? AND item_key < ? ORDER BY fetched_at`,
    )
    .all(server.length + 2, server + "/", server + "0");
  for (const { key, version, status, fetched_at } of rows) {
    const list = known.get(key) ?? [];
    list.push({ version, status, fetchedAt: Date.parse(fetched_at.replace(" ", "T") + "Z") });
    known.set(key, list);
  }
  return [...wanted]
    .flatMap(([key, image]) => request(image, known.get(key) ?? [], now) ?? [])
    .sort((a, b) => a.rank - b.rank || a.triedAt - b.triedAt);
}

/** Reads a response body, giving up as soon as it is larger than artwork may be. */
async function body(response: Response): Promise<Buffer> {
  const tooLarge = () => new UnusableArtwork("Jellyfin image is larger than " + MAX_IMAGE_BYTES + " bytes");
  if (Number(response.headers.get("Content-Length")) > MAX_IMAGE_BYTES) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.length;
    if (size > MAX_IMAGE_BYTES) {
      await reader?.cancel();
      throw tooLarge();
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

export interface ArtworkSyncResult {
  stored: number;
  /** The server had no usable image; asked for again when its tag changes, or after a month. */
  missing: number;
  /** Requests that failed; a later sync tries them again, after images it has not yet asked for. */
  failed: number;
  /** Images left for later syncs. */
  waiting: number;
  /** Why requests failed, each reason once. */
  errors: string[];
}

/**
 * Asks the server for the images its plays call for and Timeline does not
 * have, up to `ARTWORK_PER_SYNC`. A request that fails never fails the sync
 * around it: it is recorded and a later sync asks again.
 */
export async function syncArtwork(
  db: Database,
  serverId: string,
  fetchImage: (path: string) => Promise<Response>,
  signal?: AbortSignal,
): Promise<ArtworkSyncResult> {
  const result: ArtworkSyncResult = { stored: 0, missing: 0, failed: 0, waiting: 0, errors: [] };
  const server = serverKey(serverId);
  if (!server) return { ...result, errors: ["Jellyfin's server ID is not an ID"] };
  const images = pending(db, server, Date.now());
  result.waiting = images.length;
  let failures = 0;
  for (const image of images.slice(0, ARTWORK_PER_SYNC)) {
    signal?.throwIfAborted();
    const key: ArtworkKey = {
      source: jellyfinMeta.id,
      itemKey: `${server}/${image.owner}`,
      kind: KINDS[image.type],
      version: image.version ?? "",
    };
    const query = new URLSearchParams({ maxWidth: "800", quality: "80", format: "Webp" });
    if (image.version) query.set("tag", image.version);
    try {
      const response = await fetchImage(`/Items/${image.owner}/Images/${image.type}?${query}`);
      if (response.status === 429 || response.status === 503) {
        // The server asked to be left alone; the caller has noted for how long.
        await response.body?.cancel();
        break;
      }
      if (response.status === 404) {
        // The item or its image is gone from the server.
        await response.body?.cancel();
        markArtwork(db, key, "missing");
        result.missing++;
      } else {
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Jellyfin HTTP " + response.status);
        }
        await storeArtwork(db, key, await body(response));
        result.stored++;
      }
      failures = 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      if (!result.errors.includes(reason)) result.errors.push(reason);
      if (error instanceof UnusableArtwork) {
        // The server answered, with something that can't be kept: asking again soon would get the same.
        markArtwork(db, key, "missing");
        result.missing++;
        failures = 0;
        continue;
      }
      markArtwork(db, key, "failed");
      result.failed++;
      if (++failures === FAILURES_BEFORE_STOPPING) break;
    }
  }
  result.waiting -= result.stored + result.missing;
  return result;
}

/** The stored image for each play that has one, by event ID. */
export async function playArtwork(
  db: QueryExecutor,
  events: readonly (Play & { id: number; source_account: string | null })[],
): Promise<Record<number, EventArtwork>> {
  const wantedBy = new Map<number, { server: string; images: ImageRef[] }>();
  for (const event of events) {
    const server = serverKey(event.source_account?.split("/")[0]);
    const images = server ? playImages(event) : [];
    if (server && images.length) wantedBy.set(event.id, { server, images });
  }
  const items = [...new Set([...wantedBy.values()].flatMap(({ server, images }) => images.map((image) => `${server}/${image.owner}`)))];
  if (!items.length) return {};
  // Oldest first, so the last row kept for an item and kind is the latest fetched.
  const rows = await db.query<EventArtwork & { item: string; kind: string; version: string }>(
    `SELECT item_key AS item, kind, version, storage_path AS path, thumbhash FROM artwork
     WHERE source = 'jellyfin' AND item_key IN (${items.map(() => "?").join(",")}) AND status = 'stored'
     ORDER BY fetched_at, rowid`,
    ...items,
  );
  const stored = new Map<string, EventArtwork>();
  for (const { item, kind, version, ...image } of rows) {
    stored.set(`${item}/${kind}`, image);
    stored.set(`${item}/${kind}/${version}`, image);
  }
  const artwork: Record<number, EventArtwork> = {};
  for (const [id, { server, images }] of wantedBy) {
    for (const image of images) {
      const at = `${server}/${image.owner}/${KINDS[image.type]}`;
      // The version the play names, or failing that the last one stored for that image.
      const found = (image.version !== null && stored.get(`${at}/${image.version}`)) || stored.get(at);
      if (found) {
        artwork[id] = found;
        break;
      }
    }
  }
  return artwork;
}
