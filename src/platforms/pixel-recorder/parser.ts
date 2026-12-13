import { googleText } from "./shared/transcript";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { onImportComplete } from "../../db/import-hooks";
import type { Database } from "../../db/sqlite";
import type { ParserResult } from "../../inbox/process";
import { insertStoredAttachment } from "../../media/attachments";
import { computeHash, storeFile } from "../../media/storage";
import { decode, recordingStart } from "./decode";
import { pixelRecorderMeta } from "./meta";

const source = pixelRecorderMeta.id;
export async function importPixelRecording(db: Database, path: string): Promise<ParserResult> {
  const content = await readFile(path);
  const hash = computeHash(content);
  const duplicate = { eventsAdded: 0, detectedType: source, skipReason: "Recording already imported" };
  if (db.prepare("SELECT id FROM events WHERE source = ? AND source_id = ?").get(source, hash)) return duplicate;
  const { created, duration, words } = decode(content);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const start = recordingStart(path, created, duration, timeZone);
  const file = basename(path);
  const stored = await storeFile({ source, relativePath: hash + ".m4a", content, hash });
  const added = db.transaction(() => {
    const row = db
      .prepare(`INSERT INTO events
      (source, source_id, source_account, type, timestamp, end_timestamp, duration_ms, title, content, raw_data, import_batch)
      VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source, source_id, source_account) DO NOTHING RETURNING id`)
      .get(
        source,
        hash,
        pixelRecorderMeta.sources[0].eventTypes[0],
        new Date(start).toISOString(),
        new Date(start + duration).toISOString(),
        duration,
        "Pixel Recorder",
        words.length ? googleText(words) : null,
        JSON.stringify({ file, created, time_zone: timeZone, words }),
        source + "-" + Date.now(),
      ) as { id: number } | null;
    if (!row) return false;
    insertStoredAttachment(db, { eventId: row.id, source, sourceId: hash, filename: file, mimeType: "audio/mp4" }, stored);
    return true;
  })();
  if (!added) return duplicate;
  onImportComplete(db);
  return { eventsAdded: 1, detectedType: source };
}
