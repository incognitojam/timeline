import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAppStateDb, getSyncState } from "../../db/app-state";
import type { TimelineEvent } from "../../db/schema";

export interface T3CodeSyncState {
  /** v2 read cursor per imported database, keyed by `account|path`. */
  cursors?: Record<string, string>;
  environment?: { account: string; id: string };
  /** When each imported database last had a full read, same keys. */
  reconciledAt?: Record<string, string>;
}

// A database export can omit the sibling file that identifies a live T3 installation.
export async function readEnvironment(dbPath: string, account: string) {
  const path = join(dirname(dbPath), "environment-id");
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > 64) return;
    const id = (await readFile(path, "utf8")).trim();
    if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return { account, id };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[t3code] Cannot read the optional environment ID. Thread links are unavailable.");
    }
  }
}

export function t3ThreadUrl(events: readonly Pick<TimelineEvent, "source" | "source_account" | "conversation_id" | "raw_data">[]) {
  const first = events[0];
  if (first?.source !== "t3code") return;
  const environment = getSyncState<T3CodeSyncState>(getAppStateDb(), "t3code")?.environment;
  if (!environment || events.some(event => event.source_account !== environment.account)) return;
  const id = first.conversation_id;
  if (!id || id === "." || id === "..") return;
  let raw: { store?: unknown; thread_deleted?: unknown; thread_id?: unknown } | null;
  try {
    raw = JSON.parse(first.raw_data);
  } catch {
    return;
  }
  if (raw?.store !== "v2" || raw.thread_deleted !== false || raw.thread_id !== id) return;
  return `t3code://threads/${environment.id}/${encodeURIComponent(id)}`;
}
