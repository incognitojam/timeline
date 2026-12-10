/**
 * Artwork a source publishes for the things its events are about. The bytes go
 * through the media store like any other file; the `artwork` table says which
 * item and kind each belongs to.
 */

import sharp from "sharp";
import type { Database } from "../db/sqlite";
import { storeFile } from "./storage";
import { generateThumbHash } from "./thumbhash";

export interface ArtworkKey {
  source: string;
  /** The item within the source, such as a Jellyfin server and item ID. */
  itemKey: string;
  kind: string;
  /** The source's tag for this image; a new tag means a new image. */
  version: string;
}

const EXTENSIONS: Readonly<Record<string, string>> = { jpeg: ".jpg", png: ".png", webp: ".webp" };

/** Stores an image and records it, replacing what the item had for that kind. Throws when the bytes are not an image. */
export async function storeArtwork(db: Database, key: ArtworkKey, content: Buffer): Promise<void> {
  const { format, width, height } = await sharp(content).metadata();
  const ext = format && EXTENSIONS[format];
  if (!ext || !width || !height) throw new Error("Artwork is not a JPEG, PNG or WebP image");
  const thumbhash = await generateThumbHash(content);
  // The version is in the path because media is served as immutable.
  const stored = await storeFile({
    source: key.source,
    relativePath: `artwork/${key.itemKey}/${key.kind}-${key.version.replace(/[^A-Za-z0-9]/g, "")}${ext}`,
    content,
  });
  db.run(
    `INSERT INTO artwork (source, item_key, kind, version, status, content_hash, storage_path, file_size, width, height, thumbhash)
     VALUES (?, ?, ?, ?, 'stored', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, item_key, kind) DO UPDATE SET
       version = excluded.version, status = excluded.status, content_hash = excluded.content_hash,
       storage_path = excluded.storage_path, file_size = excluded.file_size, width = excluded.width,
       height = excluded.height, thumbhash = excluded.thumbhash, fetched_at = datetime('now')`,
    [key.source, key.itemKey, key.kind, key.version, stored.hash, stored.storagePath, stored.fileSize, width, height, thumbhash],
  );
}

/** Records that the source has no such image at this version, so it is not asked again. An image already stored is kept. */
export function markArtworkMissing(db: Database, key: ArtworkKey): void {
  db.run(
    `INSERT INTO artwork (source, item_key, kind, version, status) VALUES (?, ?, ?, ?, 'missing')
     ON CONFLICT(source, item_key, kind) DO UPDATE SET version = excluded.version, fetched_at = datetime('now')`,
    [key.source, key.itemKey, key.kind, key.version],
  );
}
