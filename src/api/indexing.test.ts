import { expect, test } from "bun:test";
import { initAppStateDb } from "../db/app-state";
import { wrapDatabase } from "../db/pool";
import { Database } from "../db/sqlite";
import { resolveEmbeddingProfile } from "../embeddings/config";
import { EVENT_LEAN_PROFILE } from "../embeddings/content";
import { ensureContentProfile, ensureModelProfile, initEmbeddingsDb, insertVector, recordEmbeddingFailure } from "../embeddings/db";
import { ATTACHMENT_IMAGE_PROFILE, MISSING_IMAGE_REASON } from "../embeddings/images";
import { conversationWindowProfile } from "../embeddings/windows";
import { upsertSyncSourcePatch } from "../sync/config";
import { skipWithoutSqliteVec } from "../testing/sqlite-vec";
import { app } from "./index";
import { getIndexingStatus } from "./indexing";

test("indexing status is private and requires authentication", async () => {
  const previous = process.env.AUTH_PASSWORD;
  const path = "/api/status/indexing";
  try {
    process.env.AUTH_PASSWORD = crypto.randomUUID();
    expect((await app.request(path)).status).toBe(401);
    const headers = { Authorization: `Basic ${btoa(`:${process.env.AUTH_PASSWORD}`)}` };
    const response = await app.request(path, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toHaveProperty("embeddings.state");
  } finally {
    if (previous === undefined) delete process.env.AUTH_PASSWORD;
    else process.env.AUTH_PASSWORD = previous;
  }
});

test("a deferral keeps the previous queue breakdown, and only successful batches estimate description time", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  upsertSyncSourcePatch("embeddings", { enabled: true, settings: { index_images: true } }, db);
  db.exec(`INSERT INTO sync_log (source,finished_at,success,skipped,duration_ms,metadata) VALUES
    ('embeddings',datetime('now'),1,0,12,'{"remainingQueueDepth":7,"images":{"remaining":5},"examined":3,"changed":1}'),
    ('embeddings',datetime('now'),1,1,0,'{"guard":"power","skipReason":"private"}'),
    ('attachment-descriptions',datetime('now'),1,0,6000,'{"described":3}'),
    ('attachment-descriptions',datetime('now'),1,0,500,'{"described":0}'),
    ('attachment-descriptions',datetime('now'),0,0,8000,'{"described":2}')`);
  db.exec("PRAGMA query_only = ON");
  const search = { config: { model: "test", dimensions: 2, base_url: "https://example.com" },
    embeddingsDb: async () => { throw new Error("private"); } };
  const result = await getIndexingStatus(db, true, search);
  expect(result).toMatchObject({
    totals: null, embeddings: { state: "power" }, descriptions: { state: "off" },
    msPerDescription: 2000, checked: 3, changed: 1, remaining: 2, imagesRemaining: 5,
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect((await getIndexingStatus(db, false, search)).embeddings.state).toBe("scheduler-off");
});

test.skipIf(skipWithoutSqliteVec)("counts only the selected model and window source without contacting a provider", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  upsertSyncSourcePatch("embeddings", { enabled: true, settings: { conversation_windows: "discord" } }, db);
  using index = new Database(":memory:");
  initEmbeddingsDb(index);
  const config = { model: "test", dimensions: 2, base_url: "https://example.com" };
  const active = ensureModelProfile(index, resolveEmbeddingProfile(config));
  const other = ensureModelProfile(index, resolveEmbeddingProfile({ ...config, model: "other" }));
  for (const profile of [EVENT_LEAN_PROFILE, ATTACHMENT_IMAGE_PROFILE, conversationWindowProfile("discord"), conversationWindowProfile("sms")]) {
    const content = ensureContentProfile(index, profile);
    for (const model of [active, other]) {
      const id = index.prepare(`INSERT INTO embedding_documents
        (source_kind,source_key,content_profile_id,content_profile_version,content_hash,rendered_content)
        VALUES ('test','key',?,?,?,'')`).run(content.id, content.version, model.name).lastInsertRowid;
      const kind = profile === ATTACHMENT_IMAGE_PROFILE ? "attachment" : profile === EVENT_LEAN_PROFILE ? "event" : "window";
      insertVector(index, Number(id), model.id, [1, 0], kind);
      recordEmbeddingFailure(index, content.id, model.id, "absent", MISSING_IMAGE_REASON);
    }
  }
  db.exec(`INSERT INTO sync_log(source,finished_at,success,metadata) VALUES ('embeddings',datetime('now'),1,
    '{"windows":{"source":"discord","pendingConversations":34,"caughtUp":false},"images":{"remaining":100,"indexed":100,"missing":0,"otherFailures":0}}')`);
  index.exec("PRAGMA query_only = ON");
  const status = await getIndexingStatus(db, true, { config, embeddingsDb: async () => wrapDatabase(index) });
  expect(status.totals).toEqual({ texts: 1, windows: 1, indexed: 1, missing: 1, failed: 0 });
  expect(status.imageProgress).toEqual({ indexed: 100, remaining: 100, missing: 0, failed: 0 });
  expect(status.windowProgress).toEqual({ pending: 34, caughtUp: false });
});

test("reports invalid settings and keeps an active batch visible after disabling its schedule", async () => {
  using db = new Database(":memory:");
  initAppStateDb(db);
  upsertSyncSourcePatch("attachment-descriptions", { enabled: true }, db);
  expect((await getIndexingStatus(db, true)).descriptions.state).toBe("invalid");
  upsertSyncSourcePatch("attachment-descriptions", { enabled: false }, db);
  db.exec("INSERT INTO sync_log(source) VALUES ('attachment-descriptions')");
  expect((await getIndexingStatus(db, true)).descriptions.state).toBe("running");
});
