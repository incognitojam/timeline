import { Database } from "../../db/sqlite";
import { initDb } from "../../db/schema";
import { Effect } from "effect";
import { loadConfig } from "../../config";
import { resolveEmbeddingProfile } from "../../embeddings/config";
import { runIndex } from "../../embeddings/index-run";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { getEmbeddingsDb, initEmbeddingsDb, insertVector } from "../../embeddings/db";
import { IMAGE_MAX_SIDE, prepareImageForEmbedding } from "../../embeddings/images";
import { LocalMediaStore, setMediaStoreOverride } from "../../media/storage";
import { seed } from "../../testing/seed";
import { skipWithoutSqliteVec } from "../../testing/sqlite-vec";
import type { SyncConfig } from "../config";
import { embeddingsSyncSource, parseEmbeddingsSyncSettings } from "./embeddings";

const vecIt = it.skipIf(skipWithoutSqliteVec);

describe("embeddings sync settings", () => {
  it("defaults the time budget and concurrency and rejects invalid values", () => {
    expect(parseEmbeddingsSyncSettings()).toEqual({
      timeBudgetMs: 60_000,
      concurrency: 4,
      indexImages: false,
      windowSource: null,
    });
    expect(
      parseEmbeddingsSyncSettings({ concurrency: 2, time_budget_ms: 5_000, index_images: true, conversation_windows: "discord" })
    ).toEqual({
      timeBudgetMs: 5_000,
      concurrency: 2,
      indexImages: true,
      windowSource: "discord",
    });
    expect(parseEmbeddingsSyncSettings({ conversation_windows: "off" })).toMatchObject({ windowSource: null });
    // Only searchable sources with conversations can be windowed.
    expect(parseEmbeddingsSyncSettings({ conversation_windows: "spotify" })).toBe("invalid conversation_windows setting");
    expect(parseEmbeddingsSyncSettings({ index_images: "yes" })).toBe("invalid index_images setting");
    expect(parseEmbeddingsSyncSettings({ concurrency: 0 })).toBe("invalid concurrency setting");
    expect(parseEmbeddingsSyncSettings({ time_budget_ms: "60s" })).toBe("invalid time_budget_ms setting");
    // A run must finish well inside the job lease.
    expect(parseEmbeddingsSyncSettings({ time_budget_ms: 5 * 60_000 })).toMatchObject({ timeBudgetMs: 5 * 60_000 });
    expect(parseEmbeddingsSyncSettings({ time_budget_ms: 5 * 60_000 + 1 })).toBe("invalid time_budget_ms setting");
  });
});

describe("embeddings sync source", () => {
  const saved = {
    TIMELINE_DB_PATH: process.env.TIMELINE_DB_PATH,
    TIMELINE_EMBEDDINGS_DB_PATH: process.env.TIMELINE_EMBEDDINGS_DB_PATH,
    TIMELINE_CONFIG: process.env.TIMELINE_CONFIG,
  };
  let dir: string;
  let timelineDbPath: string;
  let embeddingsDbPath: string;
  let server: ReturnType<typeof Bun.serve>;
  let requestedInputs: string[][];
  let failRequests: boolean;
  let rejectText: string | null;
  let nextEventId: number;
  let dimensions: number;

  function writeConfig() {
    writeFileSync(
      join(dir, "config.toml"),
      `[embeddings]\nbase_url = "${server.url}v1"\nmodel = "fake"\ndimensions = ${dimensions}\n`
    );
  }

  function insertEvents(events: Array<{ source: string; type?: string; content: string }>): number[] {
    const db = new Database(timelineDbPath);
    try {
      const insert = db.prepare(
        "INSERT INTO events (id, source, source_account, type, timestamp, title, content, raw_data) VALUES (?, ?, 'me', ?, '2026-01-01T00:00:00Z', NULL, ?, '{}')"
      );
      return seed(db, () =>
        events.map(event => {
          // Sparse ids, like the host's AUTOINCREMENT sequence.
          nextEventId += 1000;
          insert.run(nextEventId, event.source, event.type ?? "message", event.content);
          return nextEventId;
        })
      );
    } finally {
      db.close();
    }
  }

  function embeddedEventIds(): number[] {
    const db = getEmbeddingsDb(embeddingsDbPath);
    try {
      initEmbeddingsDb(db);
      return (
        db
          .prepare(
            `SELECT ede.event_id FROM embedding_vectors ev
             JOIN embedding_document_events ede ON ede.document_id = ev.document_id ORDER BY ede.event_id`
          )
          .all() as { event_id: number }[]
      ).map(row => row.event_id);
    } finally {
      db.close();
    }
  }

  function run(settings: Record<string, unknown> = {}) {
    const config: SyncConfig = { sources: { embeddings: settings } } as unknown as SyncConfig;
    return embeddingsSyncSource.sync({ verbose: false, config });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "emb-sync-"));
    timelineDbPath = join(dir, "timeline.db");
    embeddingsDbPath = join(dir, "embeddings.db");
    const seed = new Database(timelineDbPath);
    initDb(seed);
    seed.close();
    nextEventId = 0;
    requestedInputs = [];
    failRequests = false;
    rejectText = null;
    dimensions = 3;
    server = Bun.serve({
      port: 0,
      fetch: async request => {
        if (failRequests) return new Response("upstream down", { status: 503 });
        const { input } = (await request.json()) as { input: string[] };
        if (rejectText && input.some(text => text.includes(rejectText as string))) return new Response("input rejected", { status: 400 });
        requestedInputs.push(input);
        return Response.json({ data: input.map((_text, index) => ({ index, embedding: Array.from({ length: dimensions }, (_, at) => [1, index][at] ?? 0) })) });
      },
    });
    writeConfig();
    process.env.TIMELINE_DB_PATH = timelineDbPath;
    process.env.TIMELINE_EMBEDDINGS_DB_PATH = embeddingsDbPath;
    process.env.TIMELINE_CONFIG = join(dir, "config.toml");
  });

  afterEach(() => {
    server.stop(true);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  vecIt("embeds corpus events added since the last run and only those", async () => {
    const first = insertEvents([
      { source: "discord", content: "first message" },
      { source: "recall", type: "screen:capture", content: "screen text" },
      { source: "facebook", content: "second message" },
    ]);
    const firstRun = await run();
    expect(firstRun.success).toBe(true);
    expect(firstRun.eventsAdded).toBe(2);
    expect(firstRun.metadata).toMatchObject({ examined: 2, caughtUp: true, lastEventId: first[2] });
    expect(embeddedEventIds()).toEqual([first[0], first[2]]);

    const [added] = insertEvents([{ source: "discord", content: "a new message" }]);
    requestedInputs = [];
    const secondRun = await run();
    expect(secondRun.success).toBe(true);
    expect(secondRun.metadata).toMatchObject({ examined: 1, reused: 0, embedded: 1, lastEventId: added });
    expect(requestedInputs.flat()).toEqual([expect.stringContaining("a new message")]);
    expect(embeddedEventIds()).toEqual([first[0], first[2], added]);

    requestedInputs = [];
    const idleRun = await run();
    expect(idleRun.metadata).toMatchObject({ examined: 0, embedded: 0, caughtUp: true });
    expect(requestedInputs).toEqual([]);
  });

  vecIt("keeps the compact copies search reads up to date", async () => {
    dimensions = 8;
    writeConfig();
    const copied = () => {
      const db = getEmbeddingsDb(embeddingsDbPath, { readonly: true });
      try {
        return db.prepare("SELECT vector_id FROM compact_vector_values ORDER BY vector_id").all();
      } finally {
        db.close();
      }
    };
    insertEvents([{ source: "discord", content: "first message" }, { source: "discord", content: "second message" }]);
    expect((await run()).success).toBe(true);
    expect(copied()).toEqual([{ vector_id: 1 }, { vector_id: 2 }]);
    insertEvents([{ source: "discord", content: "third message" }]);
    expect((await run()).success).toBe(true);
    expect(copied()).toEqual([{ vector_id: 1 }, { vector_id: 2 }, { vector_id: 3 }]);
  });

  vecIt("re-embeds events whose text changed and stops matching text that was removed", async () => {
    const [kept, edited, emptied, gained] = insertEvents([
      { source: "discord", content: "unchanged message" },
      { source: "discord", content: "old words" },
      { source: "discord", content: "soon gone" },
      { source: "call-recordings", type: "recording:unknown", content: "" },
    ]);
    expect((await run()).success).toBe(true);
    const updateContent = (id: number, content: string) => {
      const db = new Database(timelineDbPath);
      db.prepare("UPDATE events SET content = ? WHERE id = ?").run(content, id);
      db.close();
    };
    updateContent(kept, "unchanged message");
    updateContent(edited, "new words");
    updateContent(emptied, "");
    updateContent(gained, "a transcript");

    // A provider outage leaves the old text in place and keeps the change for the next run.
    failRequests = true;
    expect((await run()).success).toBe(false);
    failRequests = false;
    requestedInputs = [];
    const changedRun = await run();
    expect(changedRun.success).toBe(true);
    // The recording, empty until now, is also past the event cursor, which finds its vector already written.
    expect(changedRun.metadata).toMatchObject({ changed: 3, examined: 1, embedded: 2 });
    expect(requestedInputs.flat()).toEqual([expect.stringContaining("new words"), expect.stringContaining("a transcript")]);

    const db = getEmbeddingsDb(embeddingsDbPath);
    try {
      initEmbeddingsDb(db);
      const documents = db
        .prepare(
          `SELECT ede.event_id, d.rendered_content FROM embedding_documents d
           JOIN embedding_vectors v ON v.document_id = d.id
           LEFT JOIN embedding_document_events ede ON ede.document_id = d.id ORDER BY ede.event_id`
        )
        .all();
      expect(documents).toEqual([
        { event_id: kept, rendered_content: expect.stringContaining("unchanged message") },
        { event_id: edited, rendered_content: expect.stringContaining("new words") },
        { event_id: gained, rendered_content: expect.stringContaining("a transcript") },
      ]);
      // No vector is left behind for the old text.
      expect(db.prepare("SELECT count(*) AS n FROM vec_model_1").get()).toEqual({ n: 3 });
    } finally {
      db.close();
    }

    requestedInputs = [];
    const idleRun = await run();
    expect(idleRun.metadata).toMatchObject({ changed: 0, examined: 0, embedded: 0 });
    expect(requestedInputs).toEqual([]);
  });

  vecIt("keeps old text searchable until new text embeds, and keeps events indexed with --include", async () => {
    const [message, listen] = insertEvents([
      { source: "discord", content: "old words" },
      { source: "spotify", type: "listen:track", content: "a song" },
    ]);
    const modelConfig = resolveEmbeddingProfile((await loadConfig()).embeddings);
    const index = (include: { source: string }[]) =>
      Effect.runPromise(
        runIndex(
          { timelineDbPath, embeddingsDbPath, modelConfig, limit: 100, concurrency: 1, batchSize: 64, filters: { include, exclude: [] } },
          { created: 0, reused: 0, embedded: 0, skipped: 0, errors: 0, embeddedBytes: 0, limit: 100, selected: 0 }
        )
      );
    await index([{ source: "spotify" }]);
    expect((await run()).success).toBe(true);
    const linked = () => {
      const db = getEmbeddingsDb(embeddingsDbPath);
      try {
        return db
          .prepare(
            `SELECT ede.event_id, d.rendered_content FROM embedding_document_events ede
             JOIN embedding_documents d ON d.id = ede.document_id ORDER BY ede.event_id, d.id`
          )
          .all();
      } finally {
        db.close();
      }
    };
    const updateContent = (id: number, content: string) => {
      const db = new Database(timelineDbPath);
      db.prepare("UPDATE events SET content = ? WHERE id = ?").run(content, id);
      db.close();
    };

    // The provider rejects the new text: the old text stays searchable.
    updateContent(message, "new words");
    updateContent(listen, "another song");
    rejectText = "new words";
    expect((await run()).metadata).toMatchObject({ changed: 2, errors: 1 });
    expect(linked()).toEqual([
      { event_id: message, rendered_content: expect.stringContaining("old words") },
      { event_id: message, rendered_content: expect.stringContaining("new words") },
      // Outside the default corpus, but it has text: its document is kept.
      { event_id: listen, rendered_content: expect.stringContaining("a song") },
    ]);

    // A full index run embeds the new text and drops the old.
    rejectText = null;
    await index([]);
    expect(linked()).toEqual([
      { event_id: message, rendered_content: expect.stringContaining("new words") },
      { event_id: listen, rendered_content: expect.stringContaining("a song") },
    ]);

    updateContent(listen, "");
    expect((await run()).success).toBe(true);
    expect(linked()).toEqual([{ event_id: message, rendered_content: expect.stringContaining("new words") }]);
  });

  vecIt("keeps a document another event shares, and drains a change backlog over several runs", async () => {
    const [first, second] = insertEvents([
      { source: "discord", content: "same words" },
      { source: "discord", content: "same words" },
    ]);
    expect((await run()).success).toBe(true);
    const db = new Database(timelineDbPath);
    db.prepare("UPDATE events SET content = 'different words' WHERE id = ?").run(first);
    const backlog = insertEvents(Array.from({ length: 40 }, (_, index) => ({ source: "discord", content: `note ${index}` })));
    expect((await run()).success).toBe(true);
    for (const id of backlog) db.prepare("UPDATE events SET content = content || ' edited' WHERE id = ?").run(id);
    db.close();
    const embeddings = getEmbeddingsDb(embeddingsDbPath);
    try {
      initEmbeddingsDb(embeddings);
      expect(
        embeddings
          .prepare(
            `SELECT ede.event_id, d.rendered_content FROM embedding_document_events ede
             JOIN embedding_documents d ON d.id = ede.document_id JOIN embedding_vectors v ON v.document_id = d.id
             WHERE ede.event_id IN (?, ?) ORDER BY ede.event_id`
          )
          .all(first, second)
      ).toEqual([
        { event_id: first, rendered_content: expect.stringContaining("different words") },
        { event_id: second, rendered_content: expect.stringContaining("same words") },
      ]);
    } finally {
      embeddings.close();
    }

    // One page of 32 changes fits a 1 ms budget at concurrency 1; the rest wait, counted, and a new event is still reached.
    const [added] = insertEvents([{ source: "discord", content: "brand new" }]);
    const cut = await run({ time_budget_ms: 1, concurrency: 1 });
    expect(cut.metadata).toMatchObject({ changed: 32, lastEventId: added, caughtUp: false, remainingQueueDepth: 8 });
    const rest = await run({ time_budget_ms: 1, concurrency: 1 });
    expect(rest.metadata).toMatchObject({ changed: 8, caughtUp: true, remainingQueueDepth: 0 });
    expect(embeddedEventIds().filter(id => backlog.includes(id))).toHaveLength(40);

    // A timeline.db restored from an older copy is behind the change cursor: all 42 changed events are read again, and only the new text embeds.
    const ahead = getEmbeddingsDb(embeddingsDbPath);
    ahead.exec("UPDATE embedding_change_cursors SET last_change_seq = 10000");
    ahead.close();
    const restored = new Database(timelineDbPath);
    restored.prepare("UPDATE events SET content = 'after the restore' WHERE id = ?").run(second);
    restored.close();
    requestedInputs = [];
    expect((await run()).metadata).toMatchObject({ changed: 42, embedded: 1 });
    expect(requestedInputs.flat()).toEqual([expect.stringContaining("after the restore")]);
  });

  vecIt("fails on a provider outage and resumes from the last complete step", async () => {
    const [eventId] = insertEvents([{ source: "discord", content: "waiting message" }]);
    failRequests = true;
    const failed = await run();
    expect(failed.success).toBe(false);
    expect(failed.error).toContain("503");
    expect(embeddedEventIds()).toEqual([]);

    failRequests = false;
    const resumed = await run();
    expect(resumed.success).toBe(true);
    expect(embeddedEventIds()).toEqual([eventId]);
  });

  vecIt("stops at the time budget without passing unindexed events", async () => {
    insertEvents([
      ...Array.from({ length: 50 }, (_, index) => ({ source: "discord", content: `message ${index}` })),
      // Counted as remaining while catching up, though the cursor passes it unexamined.
      { source: "discord", content: "" },
      // Outside the corpus, so never counted.
      { source: "recall", type: "screen:capture", content: "screen text" },
    ]);
    // One step holds a full-size batch per concurrent request: 2 × 8 events.
    const partial = await run({ time_budget_ms: 1, concurrency: 2 });
    expect(partial.success).toBe(true);
    expect(partial.metadata).toMatchObject({ examined: 16, embedded: 16, caughtUp: false, remainingQueueDepth: 35 });

    const rest = await run();
    expect(rest.metadata).toMatchObject({ examined: 34, embedded: 34, caughtUp: true, remainingQueueDepth: 0 });
    expect(embeddedEventIds()).toHaveLength(50);
  });

  vecIt("stops cleanly when aborted and resumes from the last complete step", async () => {
    insertEvents(Array.from({ length: 40 }, (_, index) => ({ source: "discord", content: `message ${index}` })));
    const controller = new AbortController();
    let requests = 0;
    server.reload({
      fetch: async request => {
        const { input } = (await request.json()) as { input: string[] };
        requests++;
        // Abort while the second step's request is in flight.
        if (requests === 2) controller.abort();
        return Response.json({ data: input.map((_text, index) => ({ index, embedding: [1, index, 0] })) });
      },
    });
    const config = { sources: { embeddings: { concurrency: 1 } } } as unknown as SyncConfig;
    const aborted = await embeddingsSyncSource.sync({ verbose: false, config, signal: controller.signal });
    expect(aborted.success).toBe(true);
    expect(aborted.error).toBeUndefined();
    expect(aborted.metadata).toMatchObject({ embedded: 8, stoppedReason: "aborted" });

    const rest = await run({ concurrency: 1 });
    expect(rest.metadata).toMatchObject({ examined: 32, embedded: 32, caughtUp: true });
    expect(embeddedEventIds()).toHaveLength(40);
  });

  vecIt("skips vectors that a concurrent index run stored first", async () => {
    insertEvents([
      { source: "discord", content: "first message" },
      { source: "discord", content: "second message" },
    ]);
    server.reload({
      fetch: async request => {
        const { input } = (await request.json()) as { input: string[] };
        // Another index run stores vectors for the same documents while this request is in flight.
        const other = getEmbeddingsDb(embeddingsDbPath);
        try {
          initEmbeddingsDb(other);
          const { id: modelProfileId } = other.prepare("SELECT id FROM embedding_model_profiles").get() as { id: number };
          for (const { id } of other.prepare("SELECT id FROM embedding_documents").all() as { id: number }[]) {
            insertVector(other, id, modelProfileId, [0, 0, 1]);
          }
        } finally {
          other.close();
        }
        return Response.json({ data: input.map((_text, index) => ({ index, embedding: [1, index, 0] })) });
      },
    });
    const result = await run();
    expect(result.success).toBe(true);
    expect(result.metadata).toMatchObject({ examined: 2, embedded: 0, skipped: 2, errors: 0 });
  });

  it("refuses to run without an [embeddings] section", async () => {
    const configPath = join(dir, "empty.toml");
    writeFileSync(configPath, "");
    process.env.TIMELINE_CONFIG = configPath;
    expect(await embeddingsSyncSource.canSync({})).toContain("Semantic search is not configured");
  });
});

describe("embeddings sync source photos", () => {
  const saved = {
    TIMELINE_DB_PATH: process.env.TIMELINE_DB_PATH,
    TIMELINE_EMBEDDINGS_DB_PATH: process.env.TIMELINE_EMBEDDINGS_DB_PATH,
    TIMELINE_CONFIG: process.env.TIMELINE_CONFIG,
  };
  const MARKER = "<__test_media__>";
  let dir: string;
  let timelineDbPath: string;
  let embeddingsDbPath: string;
  let mediaStore: LocalMediaStore;
  let server: ReturnType<typeof Bun.serve>;
  let vision: boolean;
  let propsRequests: number;
  let imageInputs: number;
  let imageDelayMs: number;
  let nextId: number;

  async function addPhoto(options: { source: string; events: number; mimeType?: string; onDisk?: boolean }) {
    nextId++;
    const image = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: nextId * 20, g: 80, b: 160 } } })
      .png()
      .toBuffer();
    const stored = await mediaStore.storeFile({ source: options.source, relativePath: `photo-${nextId}.png`, content: image });
    if (options.onDisk === false) {
      rmSync(mediaStore.getAbsolutePath(stored.storagePath));
      rmSync(join(dir, "media", "by-hash"), { recursive: true, force: true });
    }
    const db = new Database(timelineDbPath);
    try {
      const eventIds = Array.from({ length: options.events }, (_, index) => {
        const eventId = nextId * 100 + index;
        db.prepare("INSERT INTO events (id, source, type, timestamp, content) VALUES (?, ?, 'message', ?, '')").run(
          eventId,
          options.source,
          `2026-01-0${index + 1}T00:00:00Z`
        );
        db.prepare(
          "INSERT INTO attachments (event_id, source, source_id, content_hash, mime_type, storage_path, status) VALUES (?, ?, ?, ?, ?, ?, 'stored')"
        ).run(eventId, options.source, `att-${eventId}`, stored.hash, options.mimeType ?? "image/png", stored.storagePath);
        return eventId;
      });
      return { hash: stored.hash, eventIds };
    } finally {
      db.close();
    }
  }

  function photoDocuments(): Array<{ source_key: string; event_ids: string }> {
    const db = getEmbeddingsDb(embeddingsDbPath);
    try {
      initEmbeddingsDb(db);
      return db
        .prepare(
          `SELECT d.source_key, GROUP_CONCAT(ede.event_id) AS event_ids FROM embedding_documents d
           JOIN embedding_vectors v ON v.document_id = d.id
           JOIN embedding_document_events ede ON ede.document_id = d.id
           WHERE d.source_kind = 'attachment' GROUP BY d.id ORDER BY d.source_key`
        )
        .all() as Array<{ source_key: string; event_ids: string }>;
    } finally {
      db.close();
    }
  }

  function run(settings: Record<string, unknown> = { index_images: true }) {
    const config: SyncConfig = { sources: { embeddings: settings } } as unknown as SyncConfig;
    return embeddingsSyncSource.sync({ verbose: false, config });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "emb-photos-"));
    timelineDbPath = join(dir, "timeline.db");
    embeddingsDbPath = join(dir, "embeddings.db");
    const seed = new Database(timelineDbPath);
    seed.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY, source TEXT, type TEXT, timestamp TEXT, end_timestamp TEXT, title TEXT, content TEXT, location_name TEXT);
      CREATE TABLE attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER, source TEXT, source_id TEXT, content_hash TEXT, mime_type TEXT, storage_path TEXT, status TEXT);
      CREATE TABLE event_text_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL);
    `);
    seed.close();
    mediaStore = new LocalMediaStore(join(dir, "media"));
    setMediaStoreOverride(mediaStore);
    vision = true;
    propsRequests = 0;
    imageInputs = 0;
    imageDelayMs = 0;
    nextId = 0;
    server = Bun.serve({
      port: 0,
      fetch: async request => {
        if (new URL(request.url).pathname === "/props") {
          propsRequests++;
          return Response.json({ media_marker: MARKER, modalities: { vision } });
        }
        const { input } = (await request.json()) as { input: unknown[] };
        for (const item of input) {
          if (typeof item === "string") continue;
          const { prompt_string, multimodal_data } = item as { prompt_string: string; multimodal_data: string[] };
          if (prompt_string !== MARKER || multimodal_data.length !== 1) return new Response("bad image input", { status: 400 });
          // The image arrives prepared as a JPEG.
          const { format } = await sharp(Buffer.from(multimodal_data[0] ?? "", "base64")).metadata();
          if (format !== "jpeg") return new Response("not a jpeg", { status: 400 });
          imageInputs++;
          await Bun.sleep(imageDelayMs);
        }
        return Response.json({ data: input.map((_item, index) => ({ index, embedding: [0, 1, index] })) });
      },
    });
    const configPath = join(dir, "config.toml");
    writeFileSync(configPath, `[embeddings]\nbase_url = "${server.url}v1"\nmodel = "fake"\ndimensions = 3\n`);
    process.env.TIMELINE_DB_PATH = timelineDbPath;
    process.env.TIMELINE_EMBEDDINGS_DB_PATH = embeddingsDbPath;
    process.env.TIMELINE_CONFIG = configPath;
  });

  afterEach(() => {
    server.stop(true);
    setMediaStoreOverride(null);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("prepares photos as JPEGs no larger than the model's input size", async () => {
    const wide = await sharp({ create: { width: 2000, height: 1000, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .png()
      .toBuffer();
    expect(await sharp(await prepareImageForEmbedding(wide)).metadata()).toMatchObject({
      format: "jpeg",
      width: IMAGE_MAX_SIDE,
      height: IMAGE_MAX_SIDE / 2,
    });
    const small = await sharp({ create: { width: 100, height: 50, channels: 3, background: "#123456" } }).webp().toBuffer();
    expect(await sharp(await prepareImageForEmbedding(small)).metadata()).toMatchObject({ format: "jpeg", width: 100, height: 50 });
  });

  vecIt("embeds each distinct photo once and links every event that carries it", async () => {
    const shared = await addPhoto({ source: "discord", events: 2 });
    const single = await addPhoto({ source: "facebook", events: 1 });
    await addPhoto({ source: "recall", events: 1 });
    await addPhoto({ source: "discord", events: 1, mimeType: "image/svg+xml" });

    const first = await run();
    expect(first.success).toBe(true);
    expect(first.metadata).toMatchObject({ images: { embedded: 2, failed: 0, remaining: 0, indexed: 2, missing: 0 }, remainingQueueDepth: 0 });
    expect(imageInputs).toBe(2);
    expect(photoDocuments()).toEqual(
      [
        { source_key: shared.hash, event_ids: shared.eventIds.join(",") },
        { source_key: single.hash, event_ids: single.eventIds.join(",") },
      ].sort((a, b) => a.source_key.localeCompare(b.source_key))
    );

    // Photos are ranked apart from event text, so text search does not see them.
    const db = getEmbeddingsDb(embeddingsDbPath);
    try {
      initEmbeddingsDb(db);
      const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(count("vec_model_1_attachment")).toBe(2);
      expect(count("vec_model_1")).toBe(0);
    } finally {
      db.close();
    }

    const second = await run();
    expect(second.metadata).toMatchObject({ images: { embedded: 0, failed: 0, remaining: 0 } });
    expect(imageInputs).toBe(2);
  });

  vecIt("stops starting photos at the time budget and resumes on the next run", async () => {
    for (let photo = 0; photo < 8; photo++) await addPhoto({ source: "discord", events: 1 });
    // Each photo takes 150 ms, so a 400 ms budget runs out partway through.
    imageDelayMs = 150;
    const partial = await run({ index_images: true, time_budget_ms: 400, concurrency: 1 });
    const images = (partial.metadata as { images: { embedded: number; remaining: number } }).images;
    expect(images.embedded).toBeLessThan(8);
    expect(images.remaining).toBe(8 - images.embedded);

    imageDelayMs = 0;
    const rest = await run();
    expect(rest.metadata).toMatchObject({ images: { embedded: images.remaining, remaining: 0 } });
  });

  vecIt("records a photo missing from media storage once and skips it afterwards", async () => {
    await addPhoto({ source: "discord", events: 1, onDisk: false });
    const first = await run();
    expect(first.success).toBe(false);
    expect(first.error).toContain("1 images failed to embed");
    expect(first.metadata).toMatchObject({ images: { embedded: 0, failed: 1 } });

    const second = await run();
    expect(second.success).toBe(true);
    expect(second.metadata).toMatchObject({ images: { embedded: 0, failed: 0, remaining: 0, missing: 1, indexed: 0, otherFailures: 0 } });
  });

  vecIt("fails the run when the embeddings server cannot embed images", async () => {
    vision = false;
    await addPhoto({ source: "discord", events: 1 });
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.error).toContain("--mmproj");
    expect(photoDocuments()).toEqual([]);
  });

  vecIt("leaves photos alone unless index_images is on", async () => {
    await addPhoto({ source: "discord", events: 1 });
    const result = await run({});
    expect(result.success).toBe(true);
    expect(result.metadata).not.toHaveProperty("images");
    expect(propsRequests).toBe(0);
    expect(photoDocuments()).toEqual([]);
  });
});
