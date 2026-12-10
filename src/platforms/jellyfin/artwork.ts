import type { Database } from "../../db/sqlite";
import type { QueryExecutor } from "../../db/pool";
import { markArtworkMissing, storeArtwork } from "../../media/artwork";
import type { EventArtwork } from "../../shared/artwork";
import { compact } from "./ids";
import { jellyfinMeta } from "./meta";

/** The most images one sync downloads. The rest wait for later syncs, the latest plays first. */
export const ARTWORK_PER_SYNC = 200;
/** A server that fails this many downloads in a row is left alone until the next sync. */
const FAILURES_BEFORE_STOPPING = 3;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

type ImageType = "Primary" | "Backdrop";
const KINDS = { Primary: "primary", Backdrop: "backdrop" } as const satisfies Record<ImageType, string>;

interface Wanted {
  item: string;
  type: ImageType;
  version: string;
}

interface PlayedImages {
  episode: number;
  id: string;
  primaryTag: string | null;
  backdropTag: string | null;
  parentId: string | null;
  parentTag: string | null;
}

/**
 * A film is shown by its backdrop, or its poster when it has none. An episode
 * is shown by its own still, with a backdrop, usually its series', behind it
 * for when there is no still.
 */
function wanted(play: PlayedImages): Wanted[] {
  const images: Wanted[] = [];
  if (play.backdropTag) images.push({ item: compact(play.id), type: "Backdrop", version: play.backdropTag });
  else if (play.parentId && play.parentTag) images.push({ item: compact(play.parentId), type: "Backdrop", version: play.parentTag });
  if (play.primaryTag && (play.episode || !images.length))
    images.push({ item: compact(play.id), type: "Primary", version: play.primaryTag });
  return images;
}

/** Images the server's plays call for that Timeline has not fetched at their current version, latest play first. */
function pending(db: Database, server: string): Wanted[] {
  const plays = db
    .query<PlayedImages, [string]>(
      `SELECT type = 'jellyfin:episode' AS episode, MAX(timestamp),
        json_extract(raw_data, '$.item.Id') AS id,
        json_extract(raw_data, '$.item.ImageTags.Primary') AS primaryTag,
        json_extract(raw_data, '$.item.BackdropImageTags[0]') AS backdropTag,
        json_extract(raw_data, '$.item.ParentBackdropItemId') AS parentId,
        json_extract(raw_data, '$.item.ParentBackdropImageTags[0]') AS parentTag
      FROM events
      WHERE source = 'jellyfin' AND lower(source_account) LIKE ? || '/%' AND json_extract(raw_data, '$.item.Id') IS NOT NULL
      GROUP BY id ORDER BY MAX(timestamp) DESC`,
    )
    .all(server);
  const fetched = new Set(
    db
      .query<{ key: string }, [string, string]>(
        // The server's keys: everything from "<server>/" up to the character after "/".
        "SELECT item_key || '/' || kind || '/' || version AS key FROM artwork WHERE source = 'jellyfin' AND item_key >= ? AND item_key < ?",
      )
      .all(server + "/", server + "0")
      .map((row) => row.key),
  );
  const images = new Map<string, Wanted>();
  for (const image of plays.flatMap(wanted)) {
    const key = `${server}/${image.item}/${KINDS[image.type]}/${image.version}`;
    if (!fetched.has(key)) images.set(key, image);
  }
  return [...images.values()];
}

export interface ArtworkSyncResult {
  stored: number;
  /** The server had no such image; not asked again unless its tag changes. */
  missing: number;
  /** Downloads that failed and will be tried again by a later sync. */
  failed: number;
  /** Images left for later syncs. */
  waiting: number;
}

/**
 * Downloads the images the server's plays call for and Timeline does not have,
 * up to `ARTWORK_PER_SYNC`. A failed download never fails the sync around it:
 * the image stays wanted and a later sync asks again.
 */
export async function syncArtwork(
  db: Database,
  serverId: string,
  fetchImage: (path: string) => Promise<Response>,
  signal?: AbortSignal,
): Promise<ArtworkSyncResult> {
  const server = serverId.toLowerCase();
  const images = pending(db, server);
  const result: ArtworkSyncResult = { stored: 0, missing: 0, failed: 0, waiting: images.length };
  let failures = 0;
  for (const image of images.slice(0, ARTWORK_PER_SYNC)) {
    const key = { source: jellyfinMeta.id, itemKey: `${server}/${image.item}`, kind: KINDS[image.type], version: image.version };
    const query = new URLSearchParams({ tag: image.version, maxWidth: "800", quality: "80", format: "Webp" });
    try {
      const response = await fetchImage(`/Items/${image.item}/Images/${image.type}?${query}`);
      if (response.status === 404) {
        // The item or its image is gone from the server.
        await response.body?.cancel();
        markArtworkMissing(db, key);
        result.missing++;
      } else if (response.status === 429) {
        // The caller has noted when the server wants to be asked again.
        await response.body?.cancel();
        break;
      } else {
        if (!response.ok) throw new Error("Jellyfin HTTP " + response.status);
        const content = Buffer.from(await response.arrayBuffer());
        if (content.length > MAX_IMAGE_BYTES) throw new Error("Jellyfin image is too large");
        await storeArtwork(db, key, content);
        result.stored++;
      }
      failures = 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      result.failed++;
      if (++failures === FAILURES_BEFORE_STOPPING) break;
    }
  }
  result.waiting -= result.stored + result.missing;
  return result;
}

interface StoredPlay {
  session?: { ItemId?: string };
  start?: { ItemId?: string | null; item?: { SeriesId?: string | null } | null };
  item?: { ParentBackdropItemId?: string; SeriesId?: string | null } | null;
}

/** Where a play's image may be stored, best first. */
function candidates(event: { source_account: string | null; type: string; raw_data: string }): { item: string; kind: string }[] {
  const raw = JSON.parse(event.raw_data) as StoredPlay;
  const server = (event.source_account ?? "").split("/")[0]?.toLowerCase();
  const id = raw.session?.ItemId ?? raw.start?.ItemId;
  if (!server || !id) return [];
  const own = `${server}/${compact(id)}`;
  const parent = raw.item?.ParentBackdropItemId ?? raw.item?.SeriesId ?? raw.start?.item?.SeriesId;
  const behind = [
    { item: own, kind: KINDS.Backdrop },
    ...(parent ? [{ item: `${server}/${compact(parent)}`, kind: KINDS.Backdrop }] : []),
  ];
  const still = { item: own, kind: KINDS.Primary };
  return event.type === "jellyfin:episode" ? [still, ...behind] : [...behind, still];
}

/** The stored image for each play that has one, by event ID. */
export async function playArtwork(
  db: QueryExecutor,
  events: readonly { id: number; source_account: string | null; type: string; raw_data: string }[],
): Promise<Record<number, EventArtwork>> {
  const wantedBy = new Map(events.map((event) => [event.id, candidates(event)]));
  const items = [...new Set([...wantedBy.values()].flat().map((option) => option.item))];
  if (!items.length) return {};
  const rows = await db.query<EventArtwork & { item: string; kind: string }>(
    `SELECT item_key AS item, kind, storage_path AS path, thumbhash, width, height FROM artwork
     WHERE source = 'jellyfin' AND item_key IN (${items.map(() => "?").join(",")}) AND status = 'stored'`,
    ...items,
  );
  const stored = new Map(rows.map(({ item, kind, ...image }) => [`${item}/${kind}`, image]));
  const artwork: Record<number, EventArtwork> = {};
  for (const [id, options] of wantedBy) {
    const image = options.map((option) => stored.get(`${option.item}/${option.kind}`)).find(Boolean);
    if (image) artwork[id] = image;
  }
  return artwork;
}
