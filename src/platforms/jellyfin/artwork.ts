import { hiddenEventExclusionClause } from "../../db/events";
import type { QueryExecutor } from "../../db/pool";
import type { Database } from "../../db/sqlite";
import { computeHash, getMediaStore, LocalMediaStore, storeFile } from "../../media/storage";
import { compact, guidPattern } from "./ids";
import { jellyfinMeta } from "./meta";
import { MIN_SHOWN_PLAY_MS } from "./shared/plays";

export const ARTWORK_SOURCE = jellyfinMeta.id;
export const ITEMS_PER_SYNC = 40;
const WIDTH = 384;
const MAX_BYTES = 4 * 1024 * 1024;

export interface ArtworkItem {
  ImageTags?: { Primary?: string };
  BackdropImageTags?: string[];
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
}

interface Play {
  account: string;
  item: string;
  type: string;
}

// Plugin sessions and activity exports identify the same play in different shapes.
const itemId = `lower(replace(coalesce(json_extract(e.raw_data,'$.session.ItemId'),
  json_extract(e.raw_data,'$.start.ItemId')), '-', ''))`;
const artworkJoin = `jellyfin_artwork a ON a.account = lower(e.source_account) AND a.item_id = ${itemId}`;
const visible = `e.source = 'jellyfin' AND e.type IN ('jellyfin:episode','jellyfin:movie')
  AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")}`;

export async function playArtwork(db: QueryExecutor, ids: number[]) {
  if (!ids.length) return [];
  return db.query<{ id: number; storage_path: string; content_hash: string }>(
    `SELECT e.id, a.storage_path, a.content_hash FROM events e JOIN ${artworkJoin}
     WHERE e.id IN (SELECT value FROM json_each(?)) AND ${visible} AND a.status = 'stored'`,
    JSON.stringify(ids),
  );
}

function imagePath(play: Play, item: ArtworkItem) {
  const episode = play.type === "jellyfin:episode";
  const still = item.ImageTags?.Primary;
  const backdrop = item.BackdropImageTags?.[0];
  const parent = item.ParentBackdropItemId;
  const image = (id: string, type: string) => `/Items/${id}/Images/${type}?maxWidth=${WIDTH}&quality=80&format=Webp`;
  if (episode && still) return image(play.item, "Primary");
  if (backdrop) return image(play.item, "Backdrop");
  if (episode && typeof parent === "string" && guidPattern.test(parent) && item.ParentBackdropImageTags?.[0])
    return image(compact(parent), "Backdrop");
  if (still) return image(play.item, "Primary");
  return null;
}

async function readImage(response: Response) {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function thumbnail(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403, 429, 503].includes(response.status)) return "stop" as const;
    if (response.status === 404) return null;
    throw new Error("Jellyfin artwork request failed");
  }
  const bytes = await readImage(response);
  return bytes ? resize(bytes) : null;
}

export async function storeArtwork(db: Database, account: string, item: string, bytes: Buffer) {
  const content = await resize(bytes);
  await saveThumbnail(db, account, item, content);
}

function resize(bytes: Buffer) {
  // Decode and resize even when a server ignores the requested format or dimensions.
  return new Bun.Image(bytes, { maxPixels: 4096 * 4096 }).resize(WIDTH, 216, { fit: "inside" }).webp().bytes();
}

async function saveThumbnail(db: Database, account: string, item: string, content: Uint8Array) {
  const hash = computeHash(content);
  const stored = await storeFile({ source: ARTWORK_SOURCE, relativePath: `artwork/${hash}.webp`, content, hash });
  db.run(
    `INSERT INTO jellyfin_artwork (account, item_id, status, storage_path, content_hash, file_size)
     VALUES (?, ?, 'stored', ?, ?, ?) ON CONFLICT(account, item_id) DO UPDATE SET
     status = 'stored', storage_path = excluded.storage_path, content_hash = excluded.content_hash,
     file_size = excluded.file_size, checked_at = excluded.checked_at`,
    [account, item, stored.storagePath, hash, stored.fileSize],
  );
}

// A local-only restore may be missing the media directory. Rotate through
// cached entries without mistaking intentionally evicted R2 files for losses.
async function checkLocalFiles(db: Database, accounts: string) {
  const store = await getMediaStore();
  if (!(store instanceof LocalMediaStore)) return;
  const oldest = db.query<{ rowid: number; storage_path: string }, [string, number]>(`
    SELECT rowid, storage_path FROM jellyfin_artwork
    WHERE account IN (SELECT value FROM json_each(?)) AND status = 'stored'
      AND checked_at < unixepoch('now','-1 day')
    ORDER BY checked_at LIMIT ?
  `).all(accounts, ITEMS_PER_SYNC);
  for (const row of oldest) {
    const exists = await Bun.file(store.getAbsolutePath(row.storage_path)).exists();
    if (exists) db.run("UPDATE jellyfin_artwork SET checked_at = unixepoch() WHERE rowid = ?", [row.rowid]);
    else db.run("UPDATE jellyfin_artwork SET status = 'failed', checked_at = 0 WHERE rowid = ?", [row.rowid]);
  }
}

export async function syncArtwork(
  db: Database,
  server: string,
  users: string[],
  load: (user: string, ids: string[]) => Promise<Map<string, ArtworkItem>>,
  fetchImage: (path: string) => Promise<Response>,
  signal?: AbortSignal,
) {
  const accounts = new Map(users.map(user => [server.toLowerCase() + "/" + user, user]));
  const selected = JSON.stringify([...accounts.keys()]);
  await checkLocalFiles(db, selected);
  const plays = db.query<Play, [string, number, number]>(
    `SELECT lower(e.source_account) AS account, ${itemId} AS item, e.type
     FROM events e LEFT JOIN ${artworkJoin}
     WHERE ${visible} AND lower(e.source_account) IN (SELECT value FROM json_each(?))
       AND e.timestamp IS NOT NULL AND (e.duration_ms IS NULL OR e.duration_ms >= ?)
       AND (a.status IS NULL OR (a.status = 'failed' AND a.checked_at <= unixepoch('now','-1 hour')) OR (a.status = 'missing' AND a.checked_at < unixepoch('now','-30 days')))
     GROUP BY lower(e.source_account), item
     HAVING length(item) = 32 AND item NOT GLOB '*[^0-9a-f]*'
     ORDER BY a.checked_at NULLS FIRST, max(e.timestamp) DESC LIMIT ?`,
  ).all(selected, MIN_SHOWN_PLAY_MS, ITEMS_PER_SYNC);
  const result = { stored: 0, missing: 0, failed: 0 };
  const mark = (play: Play, status: "failed" | "missing") => {
    db.run(
      `INSERT INTO jellyfin_artwork (account, item_id, status) VALUES (?, ?, ?)
       ON CONFLICT(account, item_id) DO UPDATE SET status = excluded.status, checked_at = excluded.checked_at
       WHERE status <> 'stored'`, [play.account, play.item, status],
    );
    result[status]++;
  };

  // Recheck historical items against today's user and library selection, including activity imports.
  const items = new Map<string, Map<string, ArtworkItem> | null>();
  let failures = 0;
  for (const play of plays) {
    signal?.throwIfAborted();
    const user = accounts.get(play.account);
    if (!user) throw new Error("Unexpected Jellyfin account");
    let metadata = items.get(play.account);
    if (metadata === undefined) {
      const batch = plays.filter(p => p.account === play.account);
      try {
        metadata = await load(user, batch.map(p => p.item));
      } catch {
        signal?.throwIfAborted();
        for (const entry of batch) mark(entry, "failed");
        metadata = null;
      }
      items.set(play.account, metadata);
    }
    if (!metadata) continue;
    const item = metadata.get(play.item);
    const path = item && imagePath(play, item);
    if (!path) {
      mark(play, "missing");
      continue;
    }
    let content;
    try {
      content = await thumbnail(await fetchImage(path));
    } catch {
      signal?.throwIfAborted();
      // The response or error can contain credentials. Report counts only.
      mark(play, "failed");
      if (++failures === 3) break;
      continue;
    }
    if (content === "stop") {
      mark(play, "failed");
      break;
    }
    failures = 0;
    if (!content) {
      mark(play, "missing");
      continue;
    }
    signal?.throwIfAborted();
    try {
      await saveThumbnail(db, play.account, play.item, content);
    } catch {
      throw new Error("Could not save Jellyfin artwork. Check the media store and database.");
    }
    result.stored++;
  }
  return result;
}
