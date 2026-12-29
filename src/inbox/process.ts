/**
 * Inbox File Processor
 *
 * Scans inbox folders for new files and routes them to appropriate parsers.
 */

import { Database } from "../db/sqlite";
import type { InboxConfig, InboxSourceConfig } from "./config";
import { resolveSourcePath, getEnabledSources, getArchivePath } from "./config";
import {
  getTrackerDb,
  findUnprocessedFiles,
  markFileProcessed,
  getSourceStats,
} from "./tracker";
import { TIMELINE_UPLOAD_LIMIT } from "../platforms/google/location/meta";
import { isUploadName } from "../platforms/bank/shared/statement";
import { onImportComplete } from "../db/import-hooks";
import { hiddenEventExclusionClause } from "../db/events";
import { getDb, initDb } from "../db/schema";
import { getAppStateDb } from "../db/app-state";
import { startSyncLog, completeSyncLog, discardSyncLog } from "../sync/log";
import { basename, dirname, join } from "path";
import { mkdir, rename } from "fs/promises";
import { spawn } from "child_process";

export interface ProcessOptions {
  dryRun?: boolean;
  verbose?: boolean;
  only?: string[];
  signal?: AbortSignal;
  /** Link sync_log rows produced by this run back to the queue job that triggered it. */
  jobId?: number | null;
}

export interface ProcessResult {
  latestEvent?: { id: number; date: string };
  source: string;
  filesProcessed: number;
  filesSkipped: number;
  /** Files a parser left for a later run (see `ParserResult.waiting`). */
  filesWaiting: number;
  callsAdded: number;
  eventsAdded: number;
  eventsUpdated: number;
  errors: string[];
}

/**
 * Parser context - additional information passed to parsers
 */
export interface ParserContext {
  /** rclone remote name for sources that use rclone (e.g., "gdrive") */
  rcloneRemote?: string;
  /** The inbox source the file belongs to. */
  sourceName?: string;
  signal?: AbortSignal;
}

/**
 * Parser result - can be just a count or include detected type
 */
export interface ParserResult {
  callsAdded?: number;
  metadata?: Record<string, number>;
  eventsAdded: number;
  eventsUpdated?: number;
  detectedType?: string;
  skipReason?: string;
  /**
   * Why the file can't be imported yet. It is not marked processed or
   * archived, so every later run of its source tries it again.
   */
  waiting?: string;
}

/**
 * Parser registry - maps parser names to import functions
 * sourceAccount may be null for parsers that auto-detect (e.g., google-takeout)
 * Returns either a count or a ParserResult object
 */
type ParserFunction = (
  db: Database,
  filePath: string,
  sourceAccount: string | null,
  context?: ParserContext
) => Promise<number | ParserResult>;

/**
 * How a parser uses its source's `account`: `required` refuses a file without
 * one, `detected` reads it from the file when left blank, `unused` ignores it.
 */
export type InboxAccountRule = "required" | "detected" | "unused";

interface ParserDefinition {
  /** Shown in the source form's parser list. */
  label: string;
  account: InboxAccountRule;
  /** Normalises a valid account or throws an error explaining the format. */
  validateAccount?: (account: string) => Promise<string>;
  /** Stores events under the source's own name, so the account can be called anything. See `InboxSourceConfig.accountName`. */
  namesAccounts?: true;
  /** Whether a file's name may say something private, and so stays out of messages and logs. */
  privateFileName?: (name: string) => boolean;
  /** The event source whose `source_account` values the form suggests. */
  eventSource?: string;
  /** Patterns a new source starts with. */
  defaultPatterns?: string[];
  tokenEligible: boolean;
  /** The only file extension an upload to a source using this parser may have, whatever its patterns. */
  uploadExtension?: string;
  /** A larger streamed token upload than {@link STREAMED_UPLOAD_MAX_BYTES}, for files that are routinely bigger. */
  maxStreamedUploadBytes?: number;
  leavesWaiting?: true;
  load: () => Promise<ParserFunction>;
}

/** Streamed token uploads a parser doesn't raise stay well under Bun's default 128 MiB request limit. */
export const STREAMED_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;

const PARSERS: Record<string, ParserDefinition> = {
  "jellyfin-activity": {
    label: "Jellyfin activity log",
    account: "unused",
    tokenEligible: false,
    load: async () => {
      const { importActivityFile } = await import("../platforms/jellyfin/activity-import");
      return async (db, path) => ({ ...(await importActivityFile(db, path)), detectedType: "jellyfin" });
    },
  },
  "sms-backup-restore": {
    label: "SMS Backup & Restore",
    account: "required",
    eventSource: "phone",
    defaultPatterns: ["*.xml"],
    tokenEligible: true,
    load: async () => {
      const module = await import("../platforms/phone/parser");
      return module.processSmsFile;
    },
  },
  "google-takeout": {
    label: "Google Takeout",
    account: "detected",
    defaultPatterns: ["*.zip"],
    tokenEligible: false,
    load: async () => {
      const { processGoogleTakeoutZip } = await import("../platforms/google/takeout/handler");
      // Wrap to pass context as options
      return (db, filePath, sourceAccount, context) =>
        processGoogleTakeoutZip(db, filePath, sourceAccount, {
          rcloneRemote: context?.rcloneRemote,
        });
    },
  },
  "google-timeline": {
    label: "Google Timeline export",
    privateFileName: () => true,
    account: "required",
    eventSource: "google-location",
    defaultPatterns: ["*.json"],
    tokenEligible: true,
    load: async () => {
      const { importTimelineData } = await import("../platforms/google/location/parser-timeline");
      return (db, filePath, sourceAccount) => {
        if (!sourceAccount) {
          throw new Error("google-timeline parser requires a source account");
        }
        return importTimelineData(db, filePath, sourceAccount);
      };
    },
  },
  "spotify-history": {
    label: "Spotify Extended Streaming History",
    account: "required",
    eventSource: "spotify",
    defaultPatterns: ["*.zip"],
    uploadExtension: ".zip",
    tokenEligible: false,
    load: async () => (await import("./zip-handlers")).processSpotifyZip,
  },
  "claude": {
    label: "Claude export",
    account: "required",
    eventSource: "claude",
    uploadExtension: ".zip",
    defaultPatterns: ["*.zip"],
    tokenEligible: false,
    load: async () => {
      const { importClaudeExport, getClaudeSkipReason } = await import("../platforms/claude/parser");
      return async (db, filePath, sourceAccount) => {
        if (!sourceAccount) {
          throw new Error("claude parser requires a source account");
        }
        const skipReason = getClaudeSkipReason(filePath);
        return { eventsAdded: await importClaudeExport(db, filePath, sourceAccount), skipReason };
      };
    },
  },
  "amex": {
    label: "American Express CSV",
    account: "required",
    eventSource: "amex",
    defaultPatterns: ["*.csv"],
    tokenEligible: true,
    load: async () => {
      const { importAmexData } = await import("../platforms/amex/parser");
      return (db, filePath, sourceAccount) => {
        if (!sourceAccount) {
          throw new Error("amex parser requires a source account");
        }
        return importAmexData(db, filePath, sourceAccount);
      };
    },
  },
  "bank": {
    label: "Bank statements",
    account: "required",
    namesAccounts: true,
    validateAccount: async (account) => (await import("../platforms/bank/parser")).normaliseAccountName(account),
    // Uploads get a name that says nothing.
    privateFileName: (name) => !isUploadName(name),
    eventSource: "bank",
    defaultPatterns: ["*.csv", "*.pdf"],
    tokenEligible: true,
    load: async () => (await import("../platforms/bank/parser")).processStatementFile,
  },
  "pixel-recorder": {
    label: "Pixel Recorder",
    uploadExtension: ".m4a",
    account: "unused",
    eventSource: "pixel-recorder",
    defaultPatterns: ["*.m4a"],
    tokenEligible: true,
    load: async () => (await import("../platforms/pixel-recorder/parser")).importPixelRecording,
  },
  "cube-acr": {
    label: "Cube ACR call recordings",
    account: "required",
    eventSource: "call-recordings",
    defaultPatterns: ["*.amr"],
    tokenEligible: true,
    leavesWaiting: true,
    load: async () => {
      const { processRecordingFile } = await import("../platforms/call-recordings/inbox");
      return processRecordingFile;
    },
  },
  "whatsapp-backup": {
    label: "WhatsApp encrypted backup",
    account: "required",
    validateAccount: async (account) => (await import("../platforms/whatsapp/parser")).normaliseAccount(account),
    eventSource: "whatsapp",
    // Only the encrypted backup, so a decrypted database never lands in the inbox or archive.
    defaultPatterns: ["*.crypt15"],
    tokenEligible: true,
    uploadExtension: ".crypt15",
    maxStreamedUploadBytes: 1024 * 1024 * 1024,
    load: async () => (await import("../platforms/whatsapp/parser")).importBackupFile,
  },
  "auto-detect": {
    label: "Auto-detect export zip",
    account: "required",
    defaultPatterns: ["*.zip"],
    tokenEligible: false,
    load: async () => {
      const { processAutoDetectZip } = await import("./zip-handlers");
      return processAutoDetectZip;
    },
  },
};

/** What the source form and API need to know about a parser. */
export interface InboxParserInfo {
  name: string;
  label: string;
  account: InboxAccountRule;
  /** Whether the account has a format beyond being non-empty. */
  accountFormat: boolean;
  defaultPatterns: string[];
  tokenEligible: boolean;
}

export function listInboxParsers(): InboxParserInfo[] {
  return Object.entries(PARSERS).map(([name, parser]) => ({
    name,
    label: parser.label,
    account: parser.account,
    accountFormat: parser.validateAccount !== undefined,
    defaultPatterns: parser.defaultPatterns ?? [],
    tokenEligible: parser.tokenEligible,
  }));
}

export function inboxParser(name: string): Pick<ParserDefinition, "tokenEligible" | "account" | "namesAccounts" | "validateAccount" | "eventSource" | "defaultPatterns" | "uploadExtension"> | null {
  return Object.hasOwn(PARSERS, name) ? PARSERS[name] ?? null : null;
}

/** Whether a source using [parser] keeps its files' names out of messages and logs. */
export function hidesFileNames(parser: string): boolean {
  return Object.hasOwn(PARSERS, parser) && PARSERS[parser]?.privateFileName !== undefined;
}

/** A file's name or path as messages and logs may give it. */
export function shownFile(parser: string, path: string): string {
  const isPrivate = Object.hasOwn(PARSERS, parser) ? PARSERS[parser]?.privateFileName : undefined;
  return isPrivate?.(basename(path)) ? "A file" : path;
}

/** The largest streamed token upload a source using [parser] takes. */
export function streamedUploadLimit(parser: string): number {
  return (Object.hasOwn(PARSERS, parser) ? PARSERS[parser]?.maxStreamedUploadBytes : undefined) ?? STREAMED_UPLOAD_MAX_BYTES;
}

/** The server's request body limit: the largest streamed upload any parser takes. */
export const MAX_REQUEST_BODY_BYTES = Math.max(
  STREAMED_UPLOAD_MAX_BYTES,
  TIMELINE_UPLOAD_LIMIT,
  ...Object.values(PARSERS).map(parser => parser.maxStreamedUploadBytes ?? 0),
);

/**
 * Whether a parser can leave a file `waiting`. An rclone source using one is
 * pulled with `rclone copy`, so a waiting file outlives its remote copy, and is
 * swept after each pull, so waiting files are retried without a new file arriving.
 */
export function parserLeavesWaiting(parser: string): boolean {
  return Object.hasOwn(PARSERS, parser) && PARSERS[parser]?.leavesWaiting === true;
}

/**
 * Get parser function for a source
 */
async function getParser(parserName: string): Promise<ParserFunction | null> {
  const loader = PARSERS[parserName];
  if (!loader) {
    return null;
  }
  return await loader.load();
}

/**
 * Process a single source's inbox folder
 */
export async function processSource(
  config: InboxConfig,
  sourceName: string,
  sourceConfig: InboxSourceConfig,
  options: ProcessOptions
): Promise<ProcessResult> {
  const result: ProcessResult = {
    source: sourceName,
    filesProcessed: 0,
    filesSkipped: 0,
    filesWaiting: 0,
    callsAdded: 0,
    eventsAdded: 0,
    eventsUpdated: 0,
    errors: [],
  };

  const sourcePath = resolveSourcePath(config, sourceConfig);

  if (options.signal?.aborted) {
    if (options.verbose) {
      console.log(`  Inbox processing aborted before starting ${sourceName}`);
    }
    return result;
  }

  // Check if directory exists
  const dir = Bun.file(sourcePath);
  try {
    // Bun.file doesn't work for directories, use stat
    const { stat } = await import("fs/promises");
    const stats = await stat(sourcePath);
    if (!stats.isDirectory()) {
      result.errors.push(`${sourcePath} is not a directory`);
      return result;
    }
  } catch {
    if (options.verbose) {
      console.log(`  Directory does not exist: ${sourcePath}`);
    }
    return result;
  }

  // Get parser
  const parser = await getParser(sourceConfig.parser);
  if (!parser) {
    result.errors.push(`Unknown parser: ${sourceConfig.parser}`);
    return result;
  }

  // Get tracker DB (app-state.db)
  const trackerDb = getTrackerDb();

  const shown = (path: string) => shownFile(sourceConfig.parser, path);

  // Find unprocessed files
  const patterns = sourceConfig.patterns || ["*"];
  const unprocessed = await findUnprocessedFiles(trackerDb, sourceName, sourcePath, patterns, shown);

  if (options.verbose) {
    console.log(`  Found ${unprocessed.length} unprocessed file(s)`);
  }

  if (unprocessed.length === 0) {
    return result;
  }

  if (options.dryRun) {
    for (const file of unprocessed) {
      console.log(`  [DRY RUN] Would process: ${shown(basename(file.path))}`);
    }
    result.filesSkipped = unprocessed.length;
    return result;
  }

  // Initialize timeline DB
  using timelineDb = getDb();
  initDb(timelineDb);
  // Inbox jobs hold the worker's write gate. Restrict the link to rows
  // inserted during this job, even if a sync ran while it was queued.
  const eventSource = inboxParser(sourceConfig.parser)?.eventSource;
  const before = eventSource && sourceConfig.account
    ? timelineDb.query<{ id: number }, []>("SELECT coalesce(max(id), 0) AS id FROM events").get()
    : null;

  // Account may be null for parsers that auto-detect (e.g., google-takeout)
  // Parsers that require an account will error with a clear message
  const accountName = sourceConfig.account ?? null;

  // Build parser context with rclone remote info if available
  const parserContext: ParserContext = { sourceName };
  if (sourceConfig.type === "rclone" && sourceConfig.remote) {
    // Extract remote name from "remotename:path" format
    const colonIndex = sourceConfig.remote.indexOf(":");
    if (colonIndex > 0) {
      parserContext.rcloneRemote = sourceConfig.remote.substring(0, colonIndex);
    }
  }
  if (options.signal) {
    parserContext.signal = options.signal;
  }

  // Get app state db for sync logging
  const appStateDb = getAppStateDb();

  // Process each file
  for (const file of unprocessed) {
    if (options.signal?.aborted) {
      if (options.verbose) {
        console.log(`  Inbox processing aborted while scanning ${sourceName}`);
      }
      break;
    }

    const startTime = Date.now();
    let logId: number | null = null;

    // Create sync_log entry before parsing so "Running" state is visible in the UI
    logId = startSyncLog(appStateDb, sourceConfig.parser, options.jobId ?? null);

    try {
      if (options.verbose) {
        console.log(`  Processing: ${shown(basename(file.path))}`);
      }

      const parserResult = await parser(timelineDb, file.path, accountName, parserContext);

      if (typeof parserResult !== "number" && parserResult.waiting) {
        // Tried again on every run, so it leaves no log row each time.
        discardSyncLog(appStateDb, logId);
        result.filesWaiting++;
        if (options.verbose) {
          console.log(`  Waiting: ${shown(basename(file.path))}: ${parserResult.waiting}`);
        }
        continue;
      }

      // Handle both number and ParserResult return types
      const eventsAdded = typeof parserResult === "number" ? parserResult : parserResult.eventsAdded;
      const eventsUpdated = typeof parserResult === "number" ? 0 : (parserResult.eventsUpdated ?? 0);
      const detectedType = typeof parserResult === "number" ? sourceConfig.parser : (parserResult.detectedType ?? sourceConfig.parser);

      if (typeof parserResult !== "number") result.callsAdded += parserResult.callsAdded ?? 0;
      result.eventsAdded += eventsAdded;
      result.eventsUpdated += eventsUpdated;
      result.filesProcessed++;

      // Mark as processed with detected type and events count
      markFileProcessed(
        trackerDb,
        sourceName,
        file.path,
        file.hash,
        file.size,
        `inbox-${sourceName}-${Date.now()}`,
        detectedType,
        eventsAdded
      );

      const skipReason = typeof parserResult === "number" ? undefined : parserResult.skipReason;
      completeSyncLog(appStateDb, logId, {
        source: detectedType,
        success: true,
        skipped: !!skipReason,
        metadata: skipReason ? { skipReason } : typeof parserResult === "object" ? parserResult.metadata : undefined,
        eventsAdded,
        eventsUpdated,
        durationMs: Date.now() - startTime,
      });

      // Archive if configured
      const archivePath = getArchivePath(config, sourceName, basename(file.path));
      if (archivePath) {
        if (options.signal?.aborted) {
          if (options.verbose) {
            console.log(`  Inbox processing aborted before archiving ${shown(basename(file.path))}`);
          }
          break;
        }

        await mkdir(dirname(archivePath), { recursive: true });
        await rename(file.path, archivePath);
        if (options.verbose) {
          console.log(`  Archived to: ${shown(archivePath)}`);
        }

        // Delete from remote after successful archive (for rclone sources)
        if (sourceConfig.type === "rclone" && sourceConfig.remote) {
          const remotePath = `${sourceConfig.remote}/${basename(file.path)}`;
          const deleted = await deleteFromRemote(
            remotePath,
            options.verbose ?? false,
            options.signal
          );
          if (deleted) {
            if (options.verbose) {
              console.log(`  Deleted from remote: ${shown(remotePath)}`);
            }
          } else {
            // Log warning but don't fail - file is safely archived
            console.warn(`  Warning: Failed to delete from remote: ${shown(remotePath)}`);
          }
        }
      }
    } catch (error) {
      const name = basename(file.path);
      // A failed move names both paths.
      const message = (error instanceof Error ? error.message : String(error)).replaceAll(name, shown(name));
      result.errors.push(`${shown(basename(file.path))}: ${message}`);
      if (options.verbose) {
        console.error(`  Error processing ${shown(basename(file.path))}:`, shown(name) === name ? error : message);
      }

      completeSyncLog(appStateDb, logId, {
        source: sourceConfig.parser,
        success: false,
        eventsAdded: 0,
        eventsUpdated: 0,
        error: message,
        durationMs: Date.now() - startTime,
      });
    }
  }

  if (result.eventsAdded > 0) onImportComplete(timelineDb);
  if (before && eventSource && accountName && result.eventsAdded > 0) {
    const latest = timelineDb.query<{ id: number; date: string }, [number, string, string]>(`
      SELECT id, substr(timestamp, 1, 10) AS date FROM events e NOT INDEXED
      WHERE id > ? AND source = ? AND source_account = ? AND timestamp IS NOT NULL
        AND source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")}
      ORDER BY timestamp DESC, id DESC LIMIT 1
    `).get(before.id, eventSource, accountName);
    if (latest) result.latestEvent = latest;
  }
  return result;
}

/**
 * Process all enabled sources
 */
export async function processAll(
  config: InboxConfig,
  options: ProcessOptions
): Promise<ProcessResult[]> {
  const results: ProcessResult[] = [];
  const sources = getEnabledSources(config);

  // Filter by --only if specified
  const only = options.only;
  const filtered = only
    ? sources.filter(([name]) => only.includes(name))
    : sources;

  if (filtered.length === 0) {
    console.log("No sources to process");
    return results;
  }

  for (const [name, sourceConfig] of filtered) {
    if (options.signal?.aborted) {
      if (options.verbose) {
        console.log("Inbox processing aborted before completing all sources");
      }
      break;
    }

    if (options.verbose) {
      console.log(`\nProcessing source: ${name}`);
    }

    const result = await processSource(config, name, sourceConfig, options);
    results.push(result);

    // Print result
    if (result.filesProcessed > 0 || result.filesWaiting > 0 || result.errors.length > 0) {
      const status = result.errors.length > 0 ? "\x1b[33m!\x1b[0m" : "\x1b[32m✓\x1b[0m";
      const waiting = result.filesWaiting > 0 ? `, ${result.filesWaiting} waiting` : "";
      console.log(
        `${status} ${name}: ${result.filesProcessed} file(s), +${result.eventsAdded} events${waiting}`
      );
    } else if (options.verbose) {
      console.log(`  No new files`);
    }

    for (const error of result.errors) {
      console.error(`  \x1b[31m✗\x1b[0m ${error}`);
    }
  }

  return results;
}

/**
 * Show status of all sources
 */
export async function showStatus(config: InboxConfig): Promise<void> {
  console.log("Inbox Sources Status");
  console.log("=".repeat(50));

  const sources = getEnabledSources(config);

  // Get tracker DB (app-state.db)
  const trackerDb = getTrackerDb();

  for (const [name, sourceConfig] of sources) {
    const sourcePath = resolveSourcePath(config, sourceConfig);
    const enabled = sourceConfig.enabled !== false ? "enabled" : "disabled";

    console.log(`\n${name} (${enabled})`);
    console.log(`  Parser: ${sourceConfig.parser}`);
    console.log(`  Path: ${sourcePath}`);

    if (sourceConfig.type === "rclone" && sourceConfig.remote) {
      console.log(`  Remote: ${sourceConfig.remote}`);
    }

    // Check if directory exists
    try {
      const { stat } = await import("fs/promises");
      await stat(sourcePath);
      console.log(`  Status: \x1b[32m✓\x1b[0m Directory exists`);
    } catch {
      console.log(`  Status: \x1b[33m!\x1b[0m Directory not found`);
    }

    // Show processing stats
    const stats = getSourceStats(trackerDb, name);
    if (stats.totalFiles > 0) {
      const sizeStr = formatBytes(stats.totalSize);
      const lastStr = stats.lastProcessed
        ? new Date(stats.lastProcessed + "Z").toLocaleString()
        : "never";
      console.log(`  Processed: ${stats.totalFiles} file(s) (${sizeStr})`);
      console.log(`  Last: ${lastStr}`);
    }
  }
}

/**
 * Format bytes to human readable string
 */
function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

/**
 * Delete a file from rclone remote after successful processing
 */
async function deleteFromRemote(
  remotePath: string,
  verbose: boolean,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }

  return new Promise((resolve) => {
    const proc = spawn("rclone", ["deletefile", remotePath], {
      stdio: verbose ? "inherit" : "pipe",
    });

    proc.on("error", () => resolve(false));
    proc.on("close", (code) => resolve(code === 0));
  });
}
