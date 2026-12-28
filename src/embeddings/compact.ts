/**
 * Compact copies of a model's event vectors, so a search reads megabytes
 * instead of every full-size vector.
 *
 * Each vector is copied twice: its sign bits, which every search scans to pick
 * candidates, and its values rounded to one byte each, which re-rank those
 * candidates. The full-size vectors stay the source of truth. Copies are made
 * in embedding_vectors.id order up to a cursor, and a search compares vectors
 * past the cursor at full size, so an index is searchable however far the
 * copies have got.
 */

import type { Database } from "../db/sqlite";
import type { QueryExecutor } from "../db/pool";
import { type ModelProfile, queryVectors, type SearchHit, vecTableName } from "./db";
import { serializeVector } from "./sqlite-vec";

/** Vectors the sign scan passes on for re-ranking. */
const CANDIDATES = 4096;
/** Results are close to exact up to about this many; a larger search scans at full size. */
const MAX_RESULTS = 256;
/** Most vectors past the cursor a search compares one by one before scanning at full size instead. */
const MAX_UNCOPIED = 1024;
const COPY_BATCH = 4096;

/** sqlite-vec packs sign bits into whole bytes. */
function canCompact(modelProfile: ModelProfile): boolean {
  return modelProfile.dimensions % 8 === 0;
}

const SCALE_BYTES = Float32Array.BYTES_PER_ELEMENT;

/** One signed byte per dimension, after the float32 step they are multiples of. */
export function encodeScaled(vector: Float32Array): Uint8Array {
  let largest = 0;
  for (let i = 0; i < vector.length; i++) largest = Math.max(largest, Math.abs(vector[i] ?? 0));
  const step = largest / 127;
  const encoded = new Uint8Array(SCALE_BYTES + vector.length);
  const view = new DataView(encoded.buffer);
  view.setFloat32(0, step, true);
  if (step === 0) return encoded;
  for (let i = 0; i < vector.length; i++) view.setInt8(SCALE_BYTES + i, Math.round((vector[i] ?? 0) / step));
  return encoded;
}

/** L2 distance from a query to an encodeScaled vector, as vec0 reports it. */
export function scaledDistance(query: Float32Array, encoded: Uint8Array): number {
  if (encoded.length !== SCALE_BYTES + query.length) {
    throw new Error(`Compact vector has ${encoded.length - SCALE_BYTES} dimensions, but the query has ${query.length}`);
  }
  const step = new DataView(encoded.buffer, encoded.byteOffset).getFloat32(0, true);
  const values = new Int8Array(encoded.buffer, encoded.byteOffset + SCALE_BYTES, query.length);
  let sum = 0;
  for (let i = 0; i < query.length; i++) {
    const difference = (query[i] ?? 0) - (values[i] ?? 0) * step;
    sum += difference * difference;
  }
  return Math.sqrt(sum);
}

export interface CompactCopyOutcome {
  copied: number;
  caughtUp: boolean;
}

/**
 * Copy event vectors added since the cursor, a batch per transaction, until
 * none remain or `deadline` passes. Every run copies at least one batch.
 */
export async function copyEventVectors(
  db: Database,
  modelProfile: ModelProfile,
  options: { deadline: number; signal?: AbortSignal }
): Promise<CompactCopyOutcome> {
  if (!canCompact(modelProfile)) return { copied: 0, caughtUp: true };
  // vec0 stores 1024 vectors per chunk and reading one walks the chunk's pages,
  // so keep a whole chunk (4 KiB per dimension) in the page cache.
  db.exec(`PRAGMA cache_size = -${4 * modelProfile.dimensions + 4096}`);
  const selectCursor = db.prepare("SELECT last_vector_id FROM compact_vector_cursors WHERE model_profile_id = ?");
  // Photo and window vectors share the id sequence but not the table; they come back null and are passed over.
  const selectBatch = db.prepare(
    `SELECT ev.id, v.embedding
     FROM (SELECT id FROM embedding_vectors WHERE model_profile_id = ? AND id > ? ORDER BY id LIMIT ${COPY_BATCH}) ev
     LEFT JOIN ${vecTableName(modelProfile.id)} v ON v.rowid = ev.id
     ORDER BY ev.id`
  );
  const insertSigns = db.prepare(
    "INSERT INTO compact_vector_signs (model_profile_id, vector_id, signs) VALUES (?, ?, vec_quantize_binary(?))"
  );
  const insertValues = db.prepare("INSERT INTO compact_vector_values (vector_id, scaled) VALUES (?, ?)");
  const setCursor = db.prepare(
    `INSERT INTO compact_vector_cursors (model_profile_id, last_vector_id) VALUES (?, ?)
     ON CONFLICT (model_profile_id) DO UPDATE SET last_vector_id = excluded.last_vector_id`
  );
  const copyBatch = db.transaction(() => {
    const cursor = selectCursor.get(modelProfile.id) as { last_vector_id: number } | null;
    const rows = selectBatch.all(modelProfile.id, cursor?.last_vector_id ?? 0) as { id: number; embedding: Uint8Array | null }[];
    const vectors = rows.flatMap(({ id, embedding }) => (embedding ? [{ id, embedding }] : []));
    // Signs first, then values: alternating would scatter the pages every search scans among those it doesn't.
    for (const { id, embedding } of vectors) insertSigns.run(modelProfile.id, id, embedding);
    for (const { id, embedding } of vectors) insertValues.run(id, encodeScaled(new Float32Array(embedding.slice().buffer)));
    const last = rows.at(-1);
    if (last) setCursor.run(modelProfile.id, last.id);
    return { copied: vectors.length, caughtUp: rows.length < COPY_BATCH };
  });

  let copied = 0;
  for (;;) {
    // Taking the write lock first means no other run can commit a lower id after this batch reads.
    const batch = copyBatch.immediate();
    copied += batch.copied;
    if (batch.caughtUp || options.signal?.aborted || Date.now() >= options.deadline) {
      return { copied, caughtUp: batch.caughtUp };
    }
    // Let the worker handle messages, such as the abort at shutdown.
    await Bun.sleep(0);
  }
}

/** The event vectors nearest a query, closest first, with every event each one's document covers. */
export async function searchEventVectors(
  db: QueryExecutor,
  vector: number[],
  modelProfile: ModelProfile,
  limit: number
): Promise<SearchHit[]> {
  return (await searchCompactVectors(db, vector, modelProfile, limit)) ?? queryVectors(db, vector, modelProfile, limit);
}

/** searchEventVectors through the compact copies, or null when they cannot serve this search. */
async function searchCompactVectors(
  db: QueryExecutor,
  vector: number[],
  modelProfile: ModelProfile,
  limit: number
): Promise<SearchHit[] | null> {
  if (!canCompact(modelProfile) || vector.length !== modelProfile.dimensions || limit > MAX_RESULTS) return null;
  // A read-only connection cannot create the tables an older index lacks.
  if (!(await db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'compact_vector_cursors'"))) return null;
  const cursor = await db.get<{ last_vector_id: number }>(
    "SELECT last_vector_id FROM compact_vector_cursors WHERE model_profile_id = ?",
    modelProfile.id
  );
  if (!cursor) return null;

  const query = serializeVector(vector);
  const candidates = await db.query<{ vector_id: number; scaled: Uint8Array }>(
    `SELECT vector_id, scaled FROM compact_vector_values WHERE vector_id IN (
       SELECT vector_id FROM compact_vector_signs WHERE model_profile_id = ?
       ORDER BY vec_distance_hamming(vec_bit(signs), vec_quantize_binary(?)) LIMIT ${CANDIDATES}
     )`,
    modelProfile.id,
    query
  );
  // Read after the copies, so an event re-embedded meanwhile is still found.
  // Photo and window vectors past the cursor are not in the event table, so they don't count towards the limit.
  const uncopied = await db.query<{ vector_id: number; distance: number }>(
    `SELECT ev.id AS vector_id, vec_distance_L2(v.embedding, ?) AS distance
     FROM embedding_vectors ev CROSS JOIN ${vecTableName(modelProfile.id)} v ON v.rowid = ev.id
     WHERE ev.model_profile_id = ? AND ev.id > ? LIMIT ${MAX_UNCOPIED + 1}`,
    query,
    modelProfile.id,
    cursor.last_vector_id
  );
  if (uncopied.length > MAX_UNCOPIED) return null;
  const distances = new Map(candidates.map(({ vector_id, scaled }) => [vector_id, scaledDistance(query, scaled)]));
  // A sync may have copied some of these since the cursor was read; the full-size distance wins.
  for (const { vector_id, distance } of uncopied) distances.set(vector_id, distance);

  // Twice as many as asked for, so vectors a sync deletes during the search don't leave the results short.
  const nearest = [...distances].sort(([, left], [, right]) => left - right).slice(0, 2 * limit);
  const rows = await db.query<{ rank: number; document_id: number; event_id: number }>(
    `SELECT found.rank, found.document_id, ede.event_id
     FROM (
       SELECT nearest.key AS rank, ev.document_id
       FROM json_each(?) nearest JOIN embedding_vectors ev ON ev.id = nearest.value
       ORDER BY nearest.key LIMIT ?
     ) found
     JOIN embedding_document_events ede ON ede.document_id = found.document_id
     ORDER BY found.rank, ede.position`,
    JSON.stringify(nearest.map(([vectorId]) => vectorId)),
    limit
  );
  return rows.map(({ rank, document_id, event_id }) => {
    const distance = nearest[rank]?.[1];
    if (distance === undefined) throw new Error(`Missing distance for search result ${rank}`);
    return { document_id, event_id, distance };
  });
}
