/**
 * Single source of truth for the DB tables that hold content-addressed media
 * (a `content_hash` plus a local `storage_path`).
 *
 * Cross-cutting media behaviors — inventory/audit, the existing-cache upload,
 * and eviction — iterate this list so none of them can independently forget a
 * table. (The read-through restore originally forgot Discord emoji precisely
 * because the set of media tables was implicit.)
 */
import type { Database } from "../db/sqlite";

export interface MediaTable {
  /** Table name. */
  table: string;
  /** Column holding the SHA-256 content hash (the remote object's identity). */
  hashCol: string;
  /** Column holding the local storage path, relative to the media root. */
  pathCol: string;
  /** Column holding the byte size. */
  sizeCol: string;
  /** Whether /api/media serves the table's files by their storage path; emoji are asked for by ID instead. */
  servedByPath: boolean;
}

export const MEDIA_TABLES: readonly MediaTable[] = [
  { table: "attachments", hashCol: "content_hash", pathCol: "storage_path", sizeCol: "file_size", servedByPath: true },
  { table: "discord_emojis", hashCol: "content_hash", pathCol: "storage_path", sizeCol: "file_size", servedByPath: false },
  { table: "artwork", hashCol: "content_hash", pathCol: "storage_path", sizeCol: "file_size", servedByPath: true },
] as const;

/**
 * The content hash stored at a media path: the key for restoring a file the
 * local cache has lost. Table and column names come from the registry above.
 */
export function contentHashAtPath(db: Database, storagePath: string): string | null {
  for (const t of MEDIA_TABLES.filter((table) => table.servedByPath)) {
    const row = db
      .query<{ hash: string }, [string]>(
        `SELECT ${t.hashCol} AS hash FROM ${t.table} WHERE ${t.pathCol} = ? AND ${t.hashCol} IS NOT NULL LIMIT 1`,
      )
      .get(storagePath);
    if (row) return row.hash;
  }
  return null;
}
