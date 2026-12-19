/**
 * ZIP File Handlers
 *
 * Processes different types of ZIP exports (Google Takeout, Spotify, etc.)
 */

import { detectClaudeCategory, extractedExports } from "../platforms/claude/export";
import { Database } from "../db/sqlite";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "path";
import { detectZipContent } from "./zip";
import { processGoogleTakeoutZip } from "../platforms/google/takeout/handler";

/**
 * Parser result with detected type
 */
interface AutoDetectResult {
  eventsAdded: number;
  eventsUpdated: number;
  detectedType: string;
  skipReason?: string;
}

/**
 * Auto-detect ZIP type and process accordingly
 */
export async function processAutoDetectZip(
  db: Database,
  zipPath: string,
  sourceAccount: string | null
): Promise<AutoDetectResult> {
  console.log(`  Extracting: ${basename(zipPath)}`);
  const extracts = extractedExports(zipPath);
  const next = await extracts.next();
  if (next.done) throw new Error("No archive to process");
  const { tempDir, files } = next.value;

  try {
    const contentType = await detectClaudeCategory(zipPath, tempDir, files) ? "claude" : detectZipContent(files);
    console.log(`  Detected type: ${contentType}`);

    let eventsAdded: number;
    let eventsUpdated = 0;

    switch (contentType) {
      case "google-takeout": {
        // Google Takeout auto-detects account, doesn't need config account
        const result = await processGoogleTakeoutZip(db, zipPath, null);
        eventsAdded = result.eventsAdded;
        eventsUpdated = result.eventsUpdated;
        break;
      }

      case "spotify":
        eventsAdded = await importSpotifyHistory(db, tempDir, files, sourceAccount);
        break;

      case "reddit":
        eventsAdded = await processRedditZip(db, tempDir, files, sourceAccount);
        break;

      case "facebook":
        eventsAdded = await processFacebookZip(db, tempDir, files, sourceAccount);
        break;

      case "linkedin":
        eventsAdded = await processLinkedInZip(db, tempDir, files, sourceAccount);
        break;

      case "instagram":
        eventsAdded = await processInstagramZip(db, tempDir, files, sourceAccount);
        break;

      case "claude":
        eventsAdded = await processClaudeZip(db, zipPath, sourceAccount);
        break;

      case "chatgpt":
        eventsAdded = await processChatGPTZip(db, zipPath, sourceAccount);
        break;

      case "unknown":
      default:
        console.log(`  Unknown ZIP format, skipping`);
        eventsAdded = 0;
    }

    const skipReason = contentType === "claude" ? (await import("../platforms/claude/parser")).getClaudeSkipReason(zipPath) : undefined;
    return { eventsAdded, eventsUpdated, detectedType: contentType, ...(skipReason ? { skipReason } : {}) };
  } finally {
    await extracts.return(undefined);
  }
}

/**
 * Process Spotify export ZIP
 */
export async function processSpotifyZip(
  db: Database,
  zipPath: string,
  sourceAccount: string | null
): Promise<number> {
  for await (const { tempDir, files } of extractedExports(zipPath)) {
    return await importSpotifyHistory(db, tempDir, files, sourceAccount);
  }
  throw new Error("No archive to process");
}

export function hasSpotifyHistory(files: string[], dir: string) {
  const history = files.filter(file => dirname(file) === dir && file.endsWith(".json"));
  return detectZipContent(history.map(file => basename(file))) === "spotify";
}

async function importSpotifyHistory(
  db: Database,
  tempDir: string,
  files: string[],
  sourceAccount: string | null
): Promise<number> {
  if (!sourceAccount) {
    throw new Error("Spotify parser requires 'account' to be specified in config");
  }
  const { importSpotifyData, SPOTIFY_HISTORY_DIR } = await import("../platforms/spotify/parser");
  const historyDir = join(tempDir, SPOTIFY_HISTORY_DIR);
  if (!hasSpotifyHistory(files, historyDir)) {
    throw new Error("Choose a Spotify Extended Streaming History ZIP containing streaming history JSON files.");
  }
  for (const file of files) {
    if (dirname(file) !== historyDir || !file.endsWith(".json")) continue;
    if (!(await lstat(file)).isFile()) throw new Error("Spotify history entries must be regular files.");
  }
  return await importSpotifyData(db, tempDir, sourceAccount);
}

/**
 * Process Reddit export ZIP
 */
async function processRedditZip(
  db: Database,
  tempDir: string,
  files: string[],
  sourceAccount: string | null
): Promise<number> {
  if (!sourceAccount) {
    throw new Error("Reddit parser requires 'account' to be specified in config");
  }
  const { importRedditData } = await import("../platforms/reddit/parser");
  return await importRedditData(db, tempDir, sourceAccount);
}

/**
 * Process Facebook export ZIP
 */
async function processFacebookZip(
  db: Database,
  tempDir: string,
  files: string[],
  sourceAccount: string | null
): Promise<number> {
  if (!sourceAccount) {
    throw new Error("Facebook parser requires 'account' to be specified in config");
  }
  const { importFacebookData } = await import("../platforms/facebook/parser");
  return await importFacebookData(db, tempDir, sourceAccount);
}

/**
 * Process LinkedIn export ZIP
 */
async function processLinkedInZip(
  db: Database,
  tempDir: string,
  files: string[],
  sourceAccount: string | null
): Promise<number> {
  if (!sourceAccount) {
    throw new Error("LinkedIn parser requires 'account' to be specified in config");
  }
  const { importLinkedInData } = await import("../platforms/linkedin/parser");
  return await importLinkedInData(db, tempDir, sourceAccount);
}

/**
 * Process Instagram export ZIP
 */
async function processInstagramZip(
  db: Database,
  tempDir: string,
  files: string[],
  sourceAccount: string | null
): Promise<number> {
  if (!sourceAccount) {
    throw new Error("Instagram parser requires 'account' to be specified in config");
  }

  // Find the messages folder - could be at different paths depending on export structure
  // Common paths: your_instagram_activity/messages, messages
  const messagesFile = files.find(
    (f) =>
      f.toLowerCase().includes("/messages/inbox/") &&
      f.includes("message_") &&
      f.endsWith(".json")
  );

  if (!messagesFile) {
    console.log("  No Instagram messages found");
    return 0;
  }

  // Navigate up to find the messages root (contains inbox/)
  let messagesPath = dirname(messagesFile);
  while (!messagesPath.toLowerCase().endsWith("/inbox") && messagesPath.includes("/")) {
    messagesPath = dirname(messagesPath);
  }
  // Go up one more to get the messages folder (parent of inbox)
  messagesPath = dirname(messagesPath);

  const { importInstagramData } = await import("../platforms/instagram/parser");
  return await importInstagramData(db, messagesPath, sourceAccount);
}

/**
 * Process Claude export ZIP
 * Note: Claude parser handles extraction itself, so we pass zipPath
 */
async function processClaudeZip(
  db: Database,
  zipPath: string,
  sourceAccount: string | null
): Promise<number> {
  if (!sourceAccount) {
    throw new Error("Claude parser requires 'account' to be specified in config");
  }
  const { importClaudeExport } = await import("../platforms/claude/parser");
  return await importClaudeExport(db, zipPath, sourceAccount);
}

/**
 * Process ChatGPT export ZIP
 * Note: ChatGPT parser handles extraction itself, so we pass zipPath
 */
async function processChatGPTZip(
  db: Database,
  zipPath: string,
  sourceAccount: string | null
): Promise<number> {
  if (!sourceAccount) {
    throw new Error("ChatGPT parser requires 'account' to be specified in config");
  }
  const { importChatGPTExport } = await import("../platforms/chatgpt/parser");
  return await importChatGPTExport(db, zipPath, sourceAccount);
}
