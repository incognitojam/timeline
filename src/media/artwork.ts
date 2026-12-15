/**
 * Artwork a source publishes for the things its events are about. The bytes go
 * through the media store like any other file; the `artwork` table says which
 * item, kind and version each belongs to.
 */

import { createHash } from "node:crypto";
import sharp from "sharp";
import type { Database } from "../db/sqlite";
import { storeFile } from "./storage";
import { generateThumbHash } from "./thumbhash";

export interface ArtworkKey {
  source: string;
  /** The item within the source, as path segments: a Jellyfin server ID and item ID. */
  itemKey: string;
  kind: string;
  /** The source's tag for this image; a new tag means a new image. Empty when the source gave none. */
  version: string;
}

/** Bytes that can't be kept as artwork: not an image, or not in a format browsers show. */
export class UnusableArtwork extends Error {}

const EXTENSIONS: Readonly<Record<string, string>> = { jpeg: ".jpg", png: ".png", webp: ".webp", gif: ".gif" };
// A key becomes part of a path under the media root, so its segments are plain names.
const SEGMENTS = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

function checked(key: ArtworkKey): ArtworkKey {
  if (!SEGMENTS.test(key.source) || !SEGMENTS.test(key.itemKey) || !/^[a-z]+$/.test(key.kind))
    throw new Error("Invalid artwork key");
  return key;
}

/** Stores an image and records it. Throws `UnusableArtwork` when the bytes are not an image a browser shows. */
export async function storeArtwork(db: Database, key: ArtworkKey, content: Buffer): Promise<void> {
  const { source, itemKey, kind, version } = checked(key);
  // sharp throws at once on an empty buffer and later on a damaged one; either way these are not an image to keep.
  const decoded = (async () => ({ ...(await sharp(content).metadata()), thumbhash: await generateThumbHash(content) }))();
  const { format, thumbhash } = await decoded.catch(() => {
    throw new UnusableArtwork("Artwork is not an image");
  });
  const ext = EXTENSIONS[format];
  if (!ext) throw new UnusableArtwork("Artwork is not a JPEG, PNG, WebP or GIF image");
  // Media is served as immutable, so each version has its own path. The tag is
  // the source's text, so the path carries a digest of it rather than the tag.
  const name = createHash("sha256").update(version).digest("hex").slice(0, 16);
  const stored = await storeFile({ source, relativePath: `artwork/${itemKey}/${kind}-${name}${ext}`, content });
  db.transaction(() => {
    db.run(
      `INSERT INTO artwork (source, item_key, kind, version, status, content_hash, storage_path, file_size, thumbhash)
       VALUES (?, ?, ?, ?, 'stored', ?, ?, ?, ?)
       ON CONFLICT(source, item_key, kind, version) DO UPDATE SET
         status = excluded.status, content_hash = excluded.content_hash, storage_path = excluded.storage_path,
         file_size = excluded.file_size, thumbhash = excluded.thumbhash, fetched_at = datetime('now')`,
      [source, itemKey, kind, version, stored.hash, stored.storagePath, stored.fileSize, thumbhash],
    );
    // Other versions that only ever failed have nothing to show for themselves and are now beside the point.
    db.run("DELETE FROM artwork WHERE source = ? AND item_key = ? AND kind = ? AND version <> ? AND status = 'failed'", [
      source,
      itemKey,
      kind,
      version,
    ]);
  })();
}

/**
 * Records that this version could not be had: `missing` when the source has no
 * usable image, `failed` when fetching it went wrong. A version already stored
 * is left as it is.
 */
export function markArtwork(db: Database, key: ArtworkKey, status: "missing" | "failed"): void {
  const { source, itemKey, kind, version } = checked(key);
  db.run(
    `INSERT INTO artwork (source, item_key, kind, version, status) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(source, item_key, kind, version) DO UPDATE SET status = excluded.status, fetched_at = datetime('now')
     WHERE artwork.status <> 'stored'`,
    [source, itemKey, kind, version, status],
  );
}
