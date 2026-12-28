import type { Database } from "bun:sqlite";
import { APICallError } from "@ai-sdk/provider";
import { generateText, type LanguageModel, RetryError } from "ai";
import sharp from "sharp";
import {
  delayAttachmentDescription,
  type FailedDescriptionAttempt,
  storeAttachmentDescription,
} from "../db/attachment-descriptions";
import type { QueryExecutor } from "../db/pool";
import { type LocalWorkGate, runLocalWork } from "../jobs/local-work";
import { visibleMessageAttachment } from "../platforms/google-messages/shared/visible-media";
import { isAttachmentDescriptionImageDimension, MAX_ATTACHMENT_DESCRIPTION_IMAGE_DIMENSION } from "../shared/attachments";
import { NOISY_MACHINE_SOURCES } from "../shared/noisy-sources";
import type { getMediaStore } from "./storage";

const INSTRUCTION = "Write a brief, factual description of this image. Transcribe prominent visible text, and name the visible objects, setting, and activity. Do not speculate about the identities of people. Reply with the description only — plain prose, no headings, lists, or preamble.";

export interface DescribeAttachmentsOptions {
  model: string;
  limit?: number;
  source?: string;
  reasoningEffort?: string;
  newest?: boolean;
  /** Whether existing descriptions are scoped to one model or all models. */
  excludeDescribedBy?: "model" | "any";
}

export interface AttachmentDescriptionCandidate {
  content_hash: string;
  source: string;
  filename: string | null;
  storage_path: string | null;
  mime_type: string;
}

export interface AttachmentDescriptionFailureSample {
  contentHash: string;
  source: string;
  filename: string | null;
  durationMs: number;
  error: {
    name: string;
    message: string;
  };
}

export interface DescribeStats {
  described: number;
  skipped: number;
  failed: number;
  remaining: number;
  firstFailure?: string;
  stoppedReason?: "time-budget" | "model-unavailable" | "consecutive-failures";
  failureSamples?: AttachmentDescriptionFailureSample[];
}

export const ATTACHMENT_DESCRIPTION_FAILURE_SAMPLE_LIMIT = 10;
// LM Studio rejects image data URLs in any other format with a 400
// ("'url' field must be a base64 encoded image"), so everything else —
// notably recall's WebP captures — is re-encoded before sending.
const MODEL_INPUT_MEDIA_TYPES = new Set(["image/png", "image/jpeg"]);

type AttachmentDescriptionSelection =
  Pick<DescribeAttachmentsOptions, "model" | "limit" | "source" | "newest" | "excludeDescribedBy">;

function attachmentColumn(tableAlias: string, column: string): string {
  return tableAlias ? `${tableAlias}.${column}` : column;
}

/** Conditions on shape alone (mime, hash) that make an attachment describable, regardless of status. */
export function describableAttachmentFilters(tableAlias = "attachments"): string[] {
  return [
    `${attachmentColumn(tableAlias, "mime_type")} LIKE 'image/%'`,
    `${attachmentColumn(tableAlias, "content_hash")} IS NOT NULL`,
  ];
}

/** Conditions that define an attachment eligible for image description. */
export function attachmentDescriptionEligibilityFilters(tableAlias = "attachments"): string[] {
  return [
    `${attachmentColumn(tableAlias, "status")} = 'stored'`,
    ...describableAttachmentFilters(tableAlias),
  ];
}

/** Conditions that define the default scheduled image-description corpus. */
function scheduledAttachmentDescriptionEligibilityFilters(): string[] {
  const excludedSources = NOISY_MACHINE_SOURCES.map((source) => `'${source}'`).join(", ");
  return [
    ...attachmentDescriptionEligibilityFilters("a"),
    `a.source NOT IN (${excludedSources})`,
    `(a.source <> 'discord' OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = a.event_id AND m.is_bot = 1))`,
    visibleMessageAttachment,
  ];
}

function attachmentDescriptionFilters(
  options: AttachmentDescriptionSelection,
): {
  filters: string[];
  params: Array<string | number>;
} {
  const filters = options.source
    ? attachmentDescriptionEligibilityFilters("a")
    : scheduledAttachmentDescriptionEligibilityFilters();
  // Another model may describe what this one could not.
  filters.push(`NOT EXISTS (
    SELECT 1
    FROM attachment_description_attempts tried
    WHERE tried.content_hash = a.content_hash
      AND tried.model = ?
      AND tried.next_attempt_at > ?
  )`);
  const params: Array<string | number> = [options.model, new Date().toISOString()];
  if (options.excludeDescribedBy === "any") {
    filters.push(`NOT EXISTS (
      SELECT 1
      FROM attachment_descriptions ad
      WHERE ad.content_hash = a.content_hash
    )`);
  } else {
    filters.push(`NOT EXISTS (
      SELECT 1
      FROM attachment_descriptions ad
      WHERE ad.content_hash = a.content_hash
        AND ad.model = ?
    )`);
    params.push(options.model);
  }
  if (options.source) {
    filters.push("a.source = ?");
    params.push(options.source);
  }
  return { filters, params };
}

/** Distinct images in the default scheduled-description corpus: `eligible` is the sum of the others. */
export interface AttachmentDescriptionCounts {
  eligible: number;
  described: number;
  waiting: number;
  /** Delayed because the file is missing. */
  missing: number;
  /** Delayed because the last attempt failed. */
  failed: number;
}

/**
 * The one source of description counts. `model` is the preferred one, whose
 * delays apply to the next run; without one, any model's delays count.
 */
export function countAttachmentDescriptions(db: Database, model: string | undefined): AttachmentDescriptionCounts;
export function countAttachmentDescriptions(db: QueryExecutor, model: string | undefined): Promise<AttachmentDescriptionCounts>;
export function countAttachmentDescriptions(
  db: Database | QueryExecutor,
  model: string | undefined,
): AttachmentDescriptionCounts | Promise<AttachmentDescriptionCounts> {
  const sql = `
    SELECT COUNT(*) AS eligible,
      COUNT(*) FILTER (WHERE described) AS described,
      COUNT(*) FILTER (WHERE NOT described AND delayed IS NULL) AS waiting,
      COUNT(*) FILTER (WHERE NOT described AND delayed = 'missing') AS missing,
      COUNT(*) FILTER (WHERE NOT described AND delayed = 'failed') AS failed
    FROM (
      SELECT
        EXISTS (SELECT 1 FROM attachment_descriptions ad WHERE ad.content_hash = images.content_hash) AS described,
        (SELECT MAX(tried.outcome) FROM attachment_description_attempts tried
          WHERE tried.content_hash = images.content_hash AND tried.next_attempt_at > ?
            ${model === undefined ? "" : "AND tried.model = ?"}) AS delayed
      FROM (
        SELECT DISTINCT a.content_hash
        FROM attachments a
        WHERE ${scheduledAttachmentDescriptionEligibilityFilters().join(" AND ")}
      ) images
    )
  `;
  const params = [new Date().toISOString(), ...(model === undefined ? [] : [model])];
  const required = (row: AttachmentDescriptionCounts | null | undefined) => {
    if (!row) throw new Error("Attachment description count query returned no result");
    return row;
  };
  return "get" in db
    ? db.get<AttachmentDescriptionCounts>(sql, ...params).then(required)
    : required(db.prepare(sql).get(...params) as AttachmentDescriptionCounts | null);
}

export function selectAttachmentsToDescribe(
  db: Database,
  options: AttachmentDescriptionSelection,
): AttachmentDescriptionCandidate[] {
  const { filters, params } = attachmentDescriptionFilters(options);

  const limitSql = options.limit ? "LIMIT ?" : "";
  if (options.limit) params.push(options.limit);

  const aggregate = options.newest ? "MAX" : "MIN";
  const direction = options.newest ? "DESC" : "ASC";
  return db.prepare(`
    SELECT
      a.content_hash,
      a.source,
      a.filename,
      a.storage_path,
      a.mime_type
    FROM (
      SELECT ${aggregate}(id) AS id
      FROM attachments a
      WHERE ${filters.join(" AND ")}
      GROUP BY content_hash
      ORDER BY ${aggregate}(id) ${direction}
      ${limitSql}
    ) picked
    JOIN attachments a ON a.id = picked.id
    ORDER BY a.id ${direction}
  `).all(...params) as AttachmentDescriptionCandidate[];
}

function displayName(candidate: AttachmentDescriptionCandidate): string {
  return candidate.filename || candidate.storage_path || "(unnamed)";
}

function providerOptionsFor(reasoningEffort: string | undefined) {
  if (!reasoningEffort) return undefined;
  return { openaiCompatible: { reasoningEffort } };
}

function descriptionAbortSignals(signal: AbortSignal | undefined, deadline: number | undefined): {
  abortSignal?: AbortSignal;
  deadlineSignal?: AbortSignal;
} {
  const deadlineSignal = deadline !== undefined
    ? AbortSignal.timeout(Math.max(0, deadline - Date.now()))
    : undefined;
  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (deadlineSignal) signals.push(deadlineSignal);
  return {
    abortSignal: signals.length === 0
      ? undefined
      : signals.length === 1
        ? signals[0]
        : AbortSignal.any(signals),
    deadlineSignal,
  };
}

function normalizeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return {
      name: error.name || "Error",
      message: error.message || String(error),
    };
  }
  return { name: "Error", message: String(error) };
}

function deadlineCausedAbort(signals: {
  abortSignal?: AbortSignal;
  deadlineSignal?: AbortSignal;
}): boolean {
  return signals.abortSignal?.aborted === true &&
    signals.deadlineSignal?.aborted === true &&
    signals.abortSignal.reason === signals.deadlineSignal.reason;
}

const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ConnectionClosed",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);

function unwrapErrors(error: unknown): unknown[] {
  const seen = new Set<unknown>();
  const pending = [error];
  const unwrapped: unknown[] = [];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    unwrapped.push(current);
    const candidate = current as { cause?: unknown };
    if (candidate.cause) pending.push(candidate.cause);
    if (RetryError.isInstance(current)) {
      pending.push(current.lastError, ...current.errors);
    }
  }
  return unwrapped;
}

function isConnectionError(error: unknown): boolean {
  return unwrapErrors(error).some((current) => {
    const candidate = current as { code?: unknown; message?: unknown };
    if (typeof candidate.code === "string" && CONNECTION_ERROR_CODES.has(candidate.code)) {
      return true;
    }
    // A response means the connection worked, whatever its message says.
    if (APICallError.isInstance(current) && current.statusCode !== undefined) return false;
    if (typeof candidate.message === "string" && /\b(?:fetch failed|failed to fetch|cannot connect to (?:the )?api)\b/iu.test(candidate.message)) {
      return true;
    }
    return false;
  });
}

function isModelUnavailableError(error: unknown): boolean {
  if (isConnectionError(error)) return true;
  return unwrapErrors(error).some((current) => {
    if (!APICallError.isInstance(current)) return false;
    const details = [current.message, current.responseBody]
      .filter((value): value is string => typeof value === "string")
      .join("\n");
    // A 404 is about the model, since images are sent inline.
    if (current.statusCode === 429 || current.statusCode === 404) return true;
    return /\bno\s+models?\s+(?:are\s+)?(?:currently\s+)?loaded\b|\bmodel[\s_]+(?:is[\s_]+)?not[\s_]+loaded\b/iu.test(details);
  });
}

export async function prepareAttachmentImageForDescription(
  image: Buffer,
  mediaType: string,
  maxImageDimension = MAX_ATTACHMENT_DESCRIPTION_IMAGE_DIMENSION,
): Promise<{ image: Buffer; mediaType: string }> {
  if (!isAttachmentDescriptionImageDimension(maxImageDimension)) {
    throw new Error(`maxImageDimension must be an integer between 1 and ${MAX_ATTACHMENT_DESCRIPTION_IMAGE_DIMENSION}`);
  }
  const source = sharp(image);
  const metadata = await source.metadata();
  if (!metadata.width || !metadata.height) {
    throw new Error("Could not determine attachment image dimensions");
  }
  const withinLimit = Math.max(metadata.width, metadata.height) <= maxImageDimension;
  if (withinLimit && MODEL_INPUT_MEDIA_TYPES.has(mediaType)) {
    return { image, mediaType };
  }

  // Sharp uses the first frame of animated GIFs by default, which is acceptable
  // here because animated inputs are only ever sent as a single still.
  const transformed = source.rotate().resize(maxImageDimension, maxImageDimension, {
    fit: "inside",
    withoutEnlargement: true,
  });
  if (metadata.format === "jpeg") {
    return { image: await transformed.jpeg().toBuffer(), mediaType: "image/jpeg" };
  }
  return { image: await transformed.png().toBuffer(), mediaType: "image/png" };
}

export async function generateAttachmentDescription(options: {
  model: LanguageModel;
  image: Buffer;
  mediaType: string;
  reasoningEffort?: string;
  maxImageDimension?: number;
  abortSignal?: AbortSignal;
}): Promise<string> {
  const image = await prepareAttachmentImageForDescription(options.image, options.mediaType, options.maxImageDimension);
  options.abortSignal?.throwIfAborted();
  const result = await generateText({
    model: options.model,
    abortSignal: options.abortSignal,
    providerOptions: providerOptionsFor(options.reasoningEffort),
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: INSTRUCTION },
          {
            type: "file",
            data: image.image,
            mediaType: image.mediaType,
          },
        ],
      },
    ],
  });
  return result.text.trim();
}

function stopDescriptionRun(
  options: { signal?: AbortSignal; deadline?: number },
  stats: DescribeStats,
  remaining: number,
): boolean {
  if (options.signal?.aborted) {
    stats.remaining = remaining;
    return true;
  }
  if (options.deadline !== undefined && Date.now() >= options.deadline) {
    stats.remaining = remaining;
    stats.stoppedReason = "time-budget";
    return true;
  }
  return false;
}

/**
 * Finished descriptions held in memory while an importer owns local work. A
 * hard kill loses at most this many, and the next run describes them again.
 */
export const MAX_PENDING_ATTACHMENT_DESCRIPTIONS = 32;
const MAX_CONSECUTIVE_DESCRIPTION_FAILURES = 5;

interface PendingDescription {
  /** Index of this attempt among the run's attempts. */
  attempt: number;
  candidate: AttachmentDescriptionCandidate;
  label: string;
  description: string;
  durationMs: number;
}

/**
 * Describe images one at a time. One that fails is left alone for a while, so it
 * cannot hold up the others. When the model becomes unavailable, that only goes
 * for the run's first image, so an outage delays at most one image per run.
 */
export async function describeAttachments(options: {
  db: Database;
  mediaStore: Awaited<ReturnType<typeof getMediaStore>>;
  languageModel: LanguageModel;
  modelRef: string;
  candidates?: AttachmentDescriptionCandidate[];
  selection?: Pick<DescribeAttachmentsOptions, "limit" | "source" | "newest">;
  reasoningEffort?: string;
  maxImageDimension?: number;
  signal?: AbortSignal;
  deadline?: number;
  /** The run's whole time budget, some of which is spent before this starts. */
  timeBudgetMs?: number;
  localWork?: LocalWorkGate;
}): Promise<DescribeStats> {
  const candidates = await runLocalWork(options.localWork, options.signal, () =>
    options.candidates ?? selectAttachmentsToDescribe(options.db, {
      model: options.modelRef,
      ...options.selection,
    }));

  const stats: DescribeStats = {
    described: 0,
    skipped: 0,
    failed: 0,
    remaining: 0,
    failureSamples: [],
  };
  // One entry per attempt, in attempt order. A queued description counts as a
  // success until its write fails, so the breaker follows the order of attempts
  // and not the order in which their outcomes arrive.
  const attemptFailed: boolean[] = [];
  const tooManyConsecutiveFailures = () => {
    let run = 0;
    for (const failed of attemptFailed) {
      run = failed ? run + 1 : 0;
      if (run >= MAX_CONSECUTIVE_DESCRIPTION_FAILURES) return true;
    }
    return false;
  };
  const recordFailure = (candidate: AttachmentDescriptionCandidate, label: string, durationMs: number, error: unknown) => {
    const normalizedError = normalizeError(error);
    stats.failed++;
    if (!stats.firstFailure) {
      stats.firstFailure = normalizedError.message;
    }
    if ((stats.failureSamples?.length ?? 0) < ATTACHMENT_DESCRIPTION_FAILURE_SAMPLE_LIMIT) {
      stats.failureSamples?.push({
        contentHash: candidate.content_hash,
        source: candidate.source,
        filename: candidate.filename,
        durationMs,
        error: normalizedError,
      });
    }
    console.error(
      `failed ${label} ${durationMs}ms: ${normalizedError.name}: ${normalizedError.message}`,
    );
  };

  const pending: PendingDescription[] = [];
  const failedAttempts: FailedDescriptionAttempt[] = [];
  const writeAll = options.db.transaction((batch: PendingDescription[], failures: FailedDescriptionAttempt[]) => {
    for (const { candidate, description, durationMs } of batch) {
      storeAttachmentDescription(options.db, {
        contentHash: candidate.content_hash, model: options.modelRef, description, durationMs,
      });
    }
    for (const failure of failures) delayAttachmentDescription(options.db, options.modelRef, failure);
  });
  const writePending = () => {
    const batch = pending.splice(0);
    const failures = failedAttempts.splice(0);
    if (batch.length + failures.length === 0) return;
    try {
      // Take the write lock first: a transaction that starts by reading gives up when the database is busy.
      writeAll.immediate(batch, failures);
    } catch (error) {
      if (failures.length > 0) console.error(`could not save ${failures.length} failed attempts: ${normalizeError(error).message}`);
      for (const item of batch) {
        attemptFailed[item.attempt] = true;
        recordFailure(item.candidate, item.label, item.durationMs, error);
      }
      return;
    }
    stats.described += batch.length;
    for (const item of batch) console.log(`described ${item.label} ${item.durationMs}ms`);
  };
  let writing: Promise<void> | undefined;
  /**
   * Write everything queued the next time local work is free. The wait takes no
   * signal: a result completed within budget must survive a wait for an
   * importer's local-work permit, and so must one queued before cancellation.
   */
  const flush = (): Promise<void> => {
    if (!writing && pending.length + failedAttempts.length > 0) {
      writing = runLocalWork(options.localWork, undefined, writePending).finally(() => {
        writing = undefined;
      });
    }
    return writing ?? Promise.resolve();
  };

  const readImage = async ({ storage_path: path, content_hash: hash }: AttachmentDescriptionCandidate) =>
    path ? options.mediaStore.readUncached(path, hash) : null;
  const usedHalfTheBudget = (since: number) =>
    options.timeBudgetMs !== undefined && Date.now() - since >= options.timeBudgetMs / 2;

  try {
    for (let index = 0; index < candidates.length; index++) {
      // Inference continues while writes wait, until the queue is full.
      if (pending.length >= MAX_PENDING_ATTACHMENT_DESCRIPTIONS) await flush();
      if (tooManyConsecutiveFailures()) {
        stats.remaining = candidates.length - index;
        stats.stoppedReason = "consecutive-failures";
        break;
      }
      if (stopDescriptionRun(options, stats, candidates.length - index)) break;
      const candidate = candidates[index];
      const started = Date.now();
      const label = `${candidate.content_hash.slice(0, 12)} ${candidate.source} ${displayName(candidate)}`;
      const abortSignals = descriptionAbortSignals(options.signal, options.deadline);
      try {
        // Read without owning local work. A media file is complete before its
        // row is stored, and an eviction that unlinks this one mid-read costs
        // one failed attempt, retried a day later. Reading uncached writes nothing
        // to the media store: a restore could re-link a file between eviction's
        // two unlink passes and leave it where eviction no longer finds it.
        const image = await readImage(candidate);
        options.signal?.throwIfAborted();
        if (!image) {
          stats.skipped++;
          console.warn(`skip ${label}: media file is missing`);
          failedAttempts.push({ contentHash: candidate.content_hash, outcome: "missing", reason: "media file is missing" });
          continue;
        }

        const description = await generateAttachmentDescription({
          model: options.languageModel,
          image,
          mediaType: candidate.mime_type,
          reasoningEffort: options.reasoningEffort,
          maxImageDimension: options.maxImageDimension,
          abortSignal: abortSignals.abortSignal,
        });
        options.signal?.throwIfAborted();
        if (!description) throw new Error("model returned an empty description");

        pending.push({ attempt: attemptFailed.push(false) - 1, candidate, label, description, durationMs: Date.now() - started });
        void flush();
      } catch (error) {
        if (options.signal?.aborted) {
          stats.remaining = candidates.length - index;
          break;
        }
        if (deadlineCausedAbort(abortSignals)) {
          stats.remaining = candidates.length - index;
          stats.stoppedReason = "time-budget";
          // One that takes this much of a run would hold up every run that reaches it.
          if (usedHalfTheBudget(started)) {
            failedAttempts.push({ contentHash: candidate.content_hash, outcome: "failed", reason: "ran out of time" });
          }
          break;
        }

        attemptFailed.push(true);
        recordFailure(candidate, label, Date.now() - started, error);
        const unavailable = isModelUnavailableError(error);
        // An image that breaks the connection itself would stop every run it starts.
        if (!unavailable || index === 0) {
          failedAttempts.push({ contentHash: candidate.content_hash, outcome: "failed", reason: normalizeError(error).message });
        }
        if (unavailable) {
          stats.remaining = candidates.length - index - 1;
          stats.stoppedReason = "model-unavailable";
          break;
        }
      }
    }
  } finally {
    do await flush(); while (pending.length + failedAttempts.length > 0);
  }
  // The last attempt or write can fail after the loop's own check.
  if (!stats.stoppedReason && tooManyConsecutiveFailures()) stats.stoppedReason = "consecutive-failures";
  return stats;
}
