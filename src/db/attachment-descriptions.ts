import type { Database } from "bun:sqlite";

const DAY_MS = 24 * 60 * 60_000;
const MAX_DELAY_DAYS = 30;

interface DescribedImage {
  contentHash: string;
  model: string;
  description: string;
  durationMs: number;
}

export interface FailedDescriptionAttempt {
  contentHash: string;
  /** Whether the image had no file, or had one that could not be described. */
  outcome: "missing" | "failed";
  reason: string;
}

/** Save a description and forget every model's failed attempts at the image. */
export function storeAttachmentDescription(db: Database, image: DescribedImage): void {
  db.transaction(() => {
    db.prepare(`
      INSERT OR REPLACE INTO attachment_descriptions (content_hash, model, description, duration_ms)
      VALUES (?, ?, ?, ?)
    `).run(image.contentHash, image.model, image.description, image.durationMs);
    db.prepare("DELETE FROM attachment_description_attempts WHERE content_hash = ?").run(image.contentHash);
  })();
}

/** Keep the model from trying an image again for a day, doubling with each failure up to 30 days. */
export function delayAttachmentDescription(db: Database, model: string, attempt: FailedDescriptionAttempt): void {
  const previous = db.prepare("SELECT attempts FROM attachment_description_attempts WHERE content_hash = ? AND model = ?")
    .get(attempt.contentHash, model) as { attempts: number } | null;
  const attempts = (previous?.attempts ?? 0) + 1;
  const delayDays = Math.min(2 ** (attempts - 1), MAX_DELAY_DAYS);
  db.prepare(`
    INSERT OR REPLACE INTO attachment_description_attempts (content_hash, model, attempts, outcome, reason, next_attempt_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(attempt.contentHash, model, attempts, attempt.outcome, attempt.reason.slice(0, 200),
    new Date(Date.now() + delayDays * DAY_MS).toISOString());
}

/** Put every delayed image back in the queue. */
export function retryDelayedAttachmentDescriptions(db: Database): void {
  db.prepare("DELETE FROM attachment_description_attempts WHERE next_attempt_at > ?").run(new Date().toISOString());
}
