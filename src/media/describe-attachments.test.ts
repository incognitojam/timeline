import { APICallError } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import sharp from "sharp";
import { retryDelayedAttachmentDescriptions } from "../db/attachment-descriptions";
import { initDb } from "../db/schema";
import { Database } from "../db/sqlite";
import { attachmentDescriptionSyncResult, selectAttachmentsForDescriptionRun } from "../sync/sources/attachment-descriptions";
import { countAttachmentDescriptions, describeAttachments } from "./describe-attachments";

const settings = { models: ["vision"], timeBudgetMs: 60_000 };
const rejection = (statusCode: number, message = "image request rejected") =>
  new APICallError({ message, statusCode, url: "http://example.test", requestBodyValues: {}, isRetryable: false });

/** The bytes of one distinct image per hash. A hash without an entry has no file. */
const files = new Map<string, Buffer>();
let db: Database;
let logs: ReturnType<typeof spyOn>[];

beforeEach(() => {
  db = new Database(":memory:");
  initDb(db);
  files.clear();
  logs = [spyOn(console, "error"), spyOn(console, "warn"), spyOn(console, "log")].map(spy => spy.mockImplementation(() => {}));
});

afterEach(() => {
  for (const log of logs) log.mockRestore();
  db.close();
});

/** Add images oldest first, so the last hash is first in the queue. */
async function addImages(...hashes: string[]) {
  const event = db.prepare(`INSERT INTO events (source, source_id, type, timestamp, raw_data)
    VALUES ('test', ?, 'message:dm', '2026-01-01T00:00:00Z', '{}')`).run(crypto.randomUUID()).lastInsertRowid;
  for (const hash of hashes) {
    db.prepare(`INSERT INTO attachments (event_id, source, source_id, content_hash, mime_type, storage_path, status)
      VALUES (?, 'test', ?, ?, 'image/png', ?, 'stored')`).run(event, hash, hash, `test/${hash}.png`);
    const background = { r: files.size, g: 0, b: 0 };
    files.set(hash, await sharp({ create: { width: 1, height: 1, channels: 3, background } }).png().toBuffer());
  }
}

/** One scheduled run, returning the images sent to the model in order. */
async function run(
  respond: (image: string) => string | Error | Promise<string>,
  options: { model?: string; signal?: AbortSignal; deadline?: number } = {},
) {
  const { model = "vision", signal, deadline } = options;
  const sent: string[] = [];
  const languageModel = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      const part = prompt.flatMap(message => message.role === "user" ? message.content : []).find(content => content.type === "file");
      if (!(part?.data instanceof Uint8Array)) throw new Error("Expected image bytes");
      const bytes = Buffer.from(part.data);
      const image = [...files].find(([, file]) => file.equals(bytes))?.[0] ?? "unknown";
      sent.push(image);
      const response = await respond(image);
      if (response instanceof Error) throw response;
      return {
        content: [{ type: "text", text: response }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
  const stats = await describeAttachments({
    db, languageModel, modelRef: model, signal, deadline, timeBudgetMs: settings.timeBudgetMs,
    candidates: selectAttachmentsForDescriptionRun(db, settings, model),
    mediaStore: { readUncached: async (_path: string, hash: string) => files.get(hash) ?? null } as never,
  });
  return { sent, result: attachmentDescriptionSyncResult(db, settings, stats, Date.now(), model, []) };
}

const describeAll = () => "A square.";
const counts = (model = "vision") => countAttachmentDescriptions(db, model);
const attempts = () => db.prepare("SELECT content_hash AS hash, outcome, reason FROM attachment_description_attempts ORDER BY hash").all();
const passDays = (days: number) => db.prepare(`UPDATE attachment_description_attempts
  SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ', next_attempt_at, ?)`).run(`-${days} days`);

test("five images that always fail no longer block the images behind them", async () => {
  await addImages("good-0", "good-1", "undecodable", "empty", "rejected", "error-0", "error-1");
  files.set("undecodable", Buffer.from("not an image"));
  const respond = (image: string) => {
    if (image.startsWith("good")) return "A square.";
    if (image === "empty") return "";
    return image === "rejected" ? rejection(400, "Failed to fetch image") : rejection(500);
  };

  const first = await run(respond);
  expect(first.sent).toEqual(["error-1", "error-0", "rejected", "empty"]);
  expect(first.result).toMatchObject({
    success: false,
    metadata: {
      stoppedReason: "consecutive-failures",
      descriptionEligibleHashes: 7, describedHashes: 0, remainingQueueDepth: 2, descriptionFailures: { missing: 0, failed: 5 },
    },
  });
  expect(attempts()).toMatchObject([
    { hash: "empty", reason: "model returned an empty description" },
    { hash: "error-0" }, { hash: "error-1" },
    { hash: "rejected", reason: "Failed to fetch image" },
    { hash: "undecodable" },
  ]);

  const second = await run(respond);
  expect(second.sent).toEqual(["good-1", "good-0"]);
  expect(second.result.success).toBe(true);
  expect((await run(respond)).sent).toEqual([]);
  expect(counts()).toEqual({ eligible: 7, described: 2, waiting: 0, missing: 0, failed: 5 });
});

test("a delay ends after a day, doubles with each failure up to 30 days, and is forgotten on success", async () => {
  await addImages("image");
  for (const days of [1, 2, 4, 8, 16, 30, 30]) {
    expect((await run(() => rejection(400))).sent).toEqual(["image"]);
    passDays(days - 0.01);
    expect((await run(describeAll)).sent).toEqual([]);
    expect(counts()).toMatchObject({ waiting: 0, failed: 1 });
    passDays(0.02);
    expect(counts()).toMatchObject({ waiting: 1, failed: 0 });
  }
  expect((await run(describeAll)).sent).toEqual(["image"]);
  expect(attempts()).toEqual([]);
});

test("another model tries a delayed image at once", async () => {
  await addImages("image");
  await run(() => rejection(400));
  expect(counts()).toMatchObject({ waiting: 0, failed: 1 });
  expect(counts("better")).toMatchObject({ waiting: 1, failed: 0 });
  expect((await run(describeAll, { model: "better" })).sent).toEqual(["image"]);
  expect(attempts()).toEqual([]);
  expect(counts()).toEqual({ eligible: 1, described: 1, waiting: 0, missing: 0, failed: 0 });
});

test("missing files are delayed apart from failures, until a retry", async () => {
  await addImages("good", "rejected", "lost", "pathless");
  db.exec("UPDATE attachments SET storage_path = NULL WHERE content_hash = 'pathless'");
  const file = files.get("lost");
  files.delete("lost");
  await run(image => image === "rejected" ? rejection(400) : "A square.");
  expect(counts()).toEqual({ eligible: 4, described: 1, waiting: 0, missing: 2, failed: 1 });

  if (file) files.set("lost", file);
  retryDelayedAttachmentDescriptions(db);
  expect(counts()).toEqual({ eligible: 4, described: 1, waiting: 3, missing: 0, failed: 0 });
  expect((await run(describeAll)).sent).toEqual(["lost", "rejected"]);
});

describe("when a run ends early", () => {
  const start = Date.now();
  let now: number;
  let end: number;
  let deadline: AbortController;
  let spies: ReturnType<typeof spyOn>[];

  beforeEach(() => {
    now = start;
    spies = [
      spyOn(Date, "now").mockImplementation(() => now),
      spyOn(AbortSignal, "timeout").mockImplementation(() => {
        deadline = new AbortController();
        return deadline.signal;
      }),
    ];
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  /** A run with a minute to spend, less what its setup takes. */
  const minute = (respond: Parameters<typeof run>[0], setupMs = 0) => {
    end = now + settings.timeBudgetMs;
    now += setupMs;
    return run(respond, { deadline: end });
  };
  /** Take the rest of the run's time, as a request the deadline cuts off does. */
  const outlast = () => {
    now = end;
    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    return Promise.reject(deadline.signal.reason);
  };

  test("slow failures that use up its budget don't use up the next one's", async () => {
    await addImages("good", "bad-0", "bad-1", "bad-2");
    const respond = (image: string) => {
      if (image === "good") return "A square.";
      now += 25_000;
      return rejection(400);
    };
    expect((await minute(respond)).sent).toEqual(["bad-2", "bad-1", "bad-0"]);
    expect((await minute(respond)).sent).toEqual(["good"]);
  });

  test("an image that always outlasts its budget is delayed even if a newer one comes first in every run", async () => {
    await addImages("old", "endless");
    const respond = (image: string) => {
      if (image === "endless") return outlast();
      now += 10_000;
      return "A square.";
    };
    await addImages("new-0");
    expect((await minute(respond)).sent).toEqual(["new-0", "endless"]);
    expect(attempts()).toMatchObject([{ hash: "endless", outcome: "failed" }]);
    await addImages("new-1");
    expect((await minute(respond)).sent).toEqual(["new-1", "old"]);
  });

  test("an image is not delayed when setup used most of the budget", async () => {
    await addImages("image");
    expect((await minute(outlast, 50_000)).sent).toEqual(["image"]);
    expect(attempts()).toEqual([]);
    expect((await minute(describeAll)).sent).toEqual(["image"]);
  });

  test("an image that always drops the connection holds up one run at a time", async () => {
    await addImages("old", "new", "breaker");
    const respond = (image: string) => image === "breaker" ? new TypeError("fetch failed") : "A square.";
    expect((await run(respond)).sent).toEqual(["breaker"]);
    expect((await run(respond)).sent).toEqual(["new", "old"]);
    // Its delay ends, and it fails again behind and then ahead of the others.
    passDays(1.01);
    await addImages("newer");
    expect((await run(respond)).sent).toEqual(["newer", "breaker"]);
    expect((await run(respond)).sent).toEqual(["breaker"]);
    passDays(1.01);
    expect((await run(respond)).sent).toEqual([]);
    expect(counts()).toEqual({ eligible: 4, described: 3, waiting: 0, missing: 0, failed: 1 });
  });

  test.each([
    ["no model is loaded", rejection(400, "No models are currently loaded")],
    ["the model is not loaded", rejection(400, "model_not_loaded")],
    ["the model does not exist", rejection(404)],
    ["the connection fails", new TypeError("fetch failed")],
    ["the provider limits the rate", rejection(429)],
  ])("only the run's first image is delayed because %s", async (_name, error) => {
    await addImages("one", "two", "three");
    const { sent, result } = await run(() => error);
    expect(sent).toEqual(["three"]);
    expect(result).toMatchObject({ success: false, metadata: { stoppedReason: "model-unavailable", remainingQueueDepth: 2 } });
    expect(attempts()).toMatchObject([{ hash: "three", outcome: "failed" }]);

    expect((await run(image => image === "one" ? error : "A square.")).sent).toEqual(["two", "one"]);
    expect(attempts()).toMatchObject([{ hash: "three" }]);
  });

  test("nothing is delayed because it was cancelled", async () => {
    await addImages("one");
    const controller = new AbortController();
    await run(() => {
      controller.abort(new Error("Stopped"));
      return rejection(400);
    }, { signal: controller.signal });
    expect(attempts()).toEqual([]);
  });
});
