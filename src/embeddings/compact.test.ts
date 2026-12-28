import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type QueryExecutor, wrapDatabase } from "../db/pool";
import { Database } from "../db/sqlite";
import { seed } from "../testing/seed";
import { skipWithoutSqliteVec } from "../testing/sqlite-vec";
import { copyEventVectors, encodeScaled, scaledDistance, searchEventVectors } from "./compact";
import {
  ensureContentProfile,
  ensureModelProfile,
  initEmbeddingsDb,
  insertVector,
  type ModelProfile,
  queryVectors,
  type SearchHit,
  unlinkEventDocuments,
  upsertDocument,
  type VectorKind,
} from "./db";
import { configureBunSqliteForSqliteVec } from "./sqlite-vec";

const vecIt = it.skipIf(skipWithoutSqliteVec);
const DIMENSIONS = 16;
/** Most a distance to a unit vector moves when its values are rounded to a byte. */
const ROUNDING = 0.01;

/** Repeatable unit vectors. */
function vectorSource(): () => number[] {
  let state = 1;
  const next = () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647 - 0.5;
  };
  return () => {
    const values = Array.from({ length: DIMENSIONS }, next);
    const length = Math.hypot(...values);
    return values.map(value => value / length);
  };
}

describe("compact vector values", () => {
  it("keeps distances close to those of the full-size vectors", () => {
    const vector = vectorSource();
    const query = new Float32Array(vector());
    for (let i = 0; i < 50; i++) {
      const stored = new Float32Array(vector());
      const exact = Math.hypot(...query.map((value, index) => value - (stored[index] ?? 0)));
      expect(Math.abs(scaledDistance(query, encodeScaled(stored)) - exact)).toBeLessThan(ROUNDING);
    }
    expect(scaledDistance(query, encodeScaled(new Float32Array(DIMENSIONS)))).toBeCloseTo(1, 5);
    expect(() => scaledDistance(query, encodeScaled(new Float32Array(8)))).toThrow("8 dimensions");
  });
});

describe("compact vector search", () => {
  let db: Database;
  let model: ModelProfile;
  let contentProfileId: number;
  let nextVector: () => number[];
  let nextEventId: number;

  /** Index one vector per new event; returns the event ids. */
  function index(count: number, kind: VectorKind = "event"): number[] {
    return seed(db, () =>
      Array.from({ length: count }, () => {
        const eventId = nextEventId++;
        const document = upsertDocument(db, {
          sourceKind: kind,
          sourceKey: String(eventId),
          title: null,
          snippet: null,
          startTimestamp: null,
          endTimestamp: null,
          contentProfileId,
          contentProfileVersion: 1,
          renderedContent: "",
          contentHash: String(eventId),
          eventIds: [eventId],
        });
        insertVector(db, document.id, model.id, nextVector(), kind);
        return eventId;
      })
    );
  }

  /** Search as the app does, also reporting whether it scanned every full-size vector. */
  async function search(
    query: number[],
    limit = 10,
    afterCandidates = () => {}
  ): Promise<{ hits: SearchHit[]; fullScan: boolean }> {
    const executor = wrapDatabase(db);
    let fullScan = false;
    const recording: QueryExecutor = {
      query: async <T>(sql: string, ...params: unknown[]) => {
        fullScan ||= sql.includes("MATCH");
        const rows = await executor.query<T>(sql, ...params);
        if (sql.includes("compact_vector_values")) afterCandidates();
        return rows;
      },
      get: (sql, ...params) => executor.get(sql, ...params),
    };
    return { hits: await searchEventVectors(recording, query, model, limit), fullScan };
  }

  /** The hits match a full scan rank for rank; only events closer together than the rounding may swap places. */
  async function expectNearest(query: number[], hits: SearchHit[]) {
    const exact = await queryVectors(wrapDatabase(db), query, model, nextEventId);
    const distances = new Map(exact.map(hit => [hit.event_id, hit.distance]));
    for (const [rank, hit] of hits.entries()) {
      expect(Math.abs(hit.distance - (exact[rank]?.distance ?? Number.NaN))).toBeLessThan(ROUNDING);
      expect(Math.abs(hit.distance - (distances.get(hit.event_id) ?? Number.NaN))).toBeLessThan(ROUNDING);
    }
  }

  const copy = (deadline = Number.POSITIVE_INFINITY) => copyEventVectors(db, model, { deadline });
  const countCopies = () =>
    db
      .prepare("SELECT (SELECT COUNT(*) FROM compact_vector_signs) AS signs, (SELECT COUNT(*) FROM compact_vector_values) AS scaled")
      .get();

  beforeEach(() => {
    if (skipWithoutSqliteVec) return;
    configureBunSqliteForSqliteVec();
    db = new Database(":memory:");
    initEmbeddingsDb(db);
    contentProfileId = ensureContentProfile(db, { name: "test", formatter: "test", version: 1 }).id;
    model = ensureModelProfile(db, {
      name: "test",
      provider: "openai-compatible",
      endpoint: "http://127.0.0.1:1234/v1/embeddings",
      model: "test",
      dimensions: DIMENSIONS,
      api_key_env: null,
      document_prefix: "",
    });
    nextVector = vectorSource();
    nextEventId = 1;
  });

  afterEach(() => {
    if (!skipWithoutSqliteVec) db.close();
  });

  vecIt("finds the same events as a full scan, before, during and after copying", async () => {
    const query = nextVector();
    index(300);
    const before = await search(query);
    expect(before.fullScan).toBe(true);

    // Even a run already out of time copies a batch.
    expect(await copy(0)).toEqual({ copied: 300, caughtUp: true });
    const copied = await search(query);
    expect(copied.fullScan).toBe(false);
    expect(copied.hits).toHaveLength(10);
    await expectNearest(query, copied.hits);

    // Vectors added since the last copy are found too.
    const added = index(300);
    const mixed = await search(query);
    expect(mixed.fullScan).toBe(false);
    expect(mixed.hits.some(hit => added.includes(hit.event_id))).toBe(true);
    await expectNearest(query, mixed.hits);

    expect(await copy()).toEqual({ copied: 300, caughtUp: true });
    await expectNearest(query, (await search(query)).hits);
    expect(await copy()).toEqual({ copied: 0, caughtUp: true });
  });

  vecIt("scans every vector when the copies cannot serve the search", async () => {
    const query = nextVector();
    index(20);
    await copy();
    expect((await search(query)).fullScan).toBe(false);
    // More results than the copies rank well.
    expect((await search(query, 300)).fullScan).toBe(true);
    // Too many vectors past the cursor to compare one by one.
    index(1100);
    const behind = await search(query);
    expect(behind.fullScan).toBe(true);
    await expectNearest(query, behind.hits);
    await copy();
    // Photos past the cursor are not compared, however many there are.
    index(1100, "attachment");
    expect((await search(query)).fullScan).toBe(false);
    // An index last written by an older version.
    db.exec("DROP TABLE compact_vector_cursors");
    expect((await search(query)).fullScan).toBe(true);
  });

  vecIt("resumes a copy between batches and ranks more vectors than it re-ranks", async () => {
    index(4000);
    index(50, "attachment");
    index(600);
    // Out of time after one batch, which passes over the photos.
    expect(await copy(0)).toEqual({ copied: 4046, caughtUp: false });
    const stored = db.prepare("SELECT embedding FROM vec_model_1 WHERE rowid = ?");
    const near = (id: number) => {
      const { embedding } = stored.get(id) as { embedding: Uint8Array };
      return Array.from(new Float32Array(embedding.slice().buffer), value => value * 0.999);
    };
    const nearest = async (id: number) => {
      const { hits, fullScan } = await search(near(id));
      expect(fullScan).toBe(false);
      return hits[0]?.event_id;
    };
    // One vector copied before the photos, one after them, and one still to copy.
    expect([await nearest(7), await nearest(4060), await nearest(4600)]).toEqual([7, 4060, 4600]);
    expect(await copy(0)).toEqual({ copied: 554, caughtUp: true });
    expect([await nearest(7), await nearest(4060), await nearest(4600)]).toEqual([7, 4060, 4600]);
  });

  vecIt("finds an event that is re-embedded while the search runs", async () => {
    index(20);
    await copy();
    const { embedding } = db.prepare("SELECT embedding FROM vec_model_1 WHERE rowid = 5").get() as { embedding: Uint8Array };
    const old = Array.from(new Float32Array(embedding.slice().buffer));
    const { hits } = await search(old, 1, () => {
      unlinkEventDocuments(db, contentProfileId, 5, null);
      nextEventId = 5;
      nextVector = () => old.map(value => value * 0.9);
      index(1);
    });
    expect(hits.map(hit => hit.event_id)).toEqual([5]);
    expect(hits[0]?.distance).toBeCloseTo(0.1, 5);
  });

  vecIt("copies event vectors only, and drops a copy with its document", async () => {
    const [first] = index(3);
    if (first === undefined) throw new Error("no event indexed");
    index(2, "attachment");
    index(1);
    expect(await copy()).toEqual({ copied: 4, caughtUp: true });
    expect(countCopies()).toEqual({ signs: 4, scaled: 4 });
    expect((await search(nextVector())).hits.map(hit => hit.event_id).sort()).toEqual([1, 2, 3, 6]);

    unlinkEventDocuments(db, contentProfileId, first, null);
    expect(countCopies()).toEqual({ signs: 3, scaled: 3 });
    expect((await search(nextVector())).hits.map(hit => hit.event_id).sort()).toEqual([2, 3, 6]);
    // A version from before the copies existed deletes only the vector it knows about.
    db.exec("DELETE FROM vec_model_1 WHERE rowid = 2; DELETE FROM embedding_vectors WHERE id = 2");
    expect(countCopies()).toEqual({ signs: 2, scaled: 2 });
  });

  vecIt("leaves a model whose sign bits do not fill whole bytes to the full scan", async () => {
    model = ensureModelProfile(db, { ...model, name: "odd", dimensions: 3 });
    nextVector = () => [1, 0, 0];
    index(1);
    expect(await copy()).toEqual({ copied: 0, caughtUp: true });
    expect(await search([1, 0, 0])).toEqual({ hits: [{ document_id: 1, event_id: 1, distance: 0 }], fullScan: true });
  });
});
