import { closeSync, openSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { openReadonlyTimelineDb } from "../../db/readonly";
import { getDb } from "../../db/schema";
import { constants, Database } from "../../db/sqlite";
import { listInboxSourceRows } from "../../inbox/sources-store";
import { runLocalWork } from "../../jobs/local-work";
import type { SyncOptions, SyncResult, SyncSource } from "../../sync/types";
import { importMacMessages, type MacMessage, normaliseAccount, planMacMessages, tableColumns, TEXT_MESSAGE_TYPE } from "./parser";
import { MAX_RECEIPT_BYTES } from "./reactions";

const MAC_LOOKBACK_MS = 7 * 86400000;
const SOURCE = "whatsapp-mac";
const NO_ACCESS = "macOS doesn’t let Timeline read WhatsApp’s messages yet. On the Mac, turn on Timeline in System Settings → Privacy & Security → Full Disk Access";
const CLOSED = "WhatsApp isn’t open on this Mac. Open it to receive messages";
// macOS keeps this file for programs with Full Disk Access.
const PROTECTED_FILE = "/Library/Application Support/com.apple.TCC/TCC.db";
const COLUMNS = {
  ZWAMESSAGE: ["Z_PK", "ZCHATSESSION", "ZGROUPMEMBER", "ZISFROMME", "ZSTANZAID", "ZMESSAGEDATE", "ZMESSAGETYPE", "ZTEXT"],
  ZWACHATSESSION: ["Z_PK", "ZCONTACTJID", "ZSESSIONTYPE", "ZPARTNERNAME"],
  ZWAGROUPMEMBER: ["Z_PK", "ZMEMBERJID"],
};

interface Cursor {
  account: string;
  file: string;
  stamp: string;
  through: number;
  // Core Data row numbers only. Recheck unseen chats after a backup.
  waiting: number[];
  revision: number;
  unsupportedReactionSchema?: true;
}

function inboxAccount() {
  const accounts = new Set(listInboxSourceRows(getAppStateDb())
    .filter(({ config }) => config.parser === "whatsapp-backup" && config.enabled !== false)
    .map(({ config }) => config.account?.trim()));
  const [account] = accounts;
  return accounts.size === 1 && account ? normaliseAccount(account) : null;
}

class UnsupportedSchema extends Error {}

function readChatStorage(path: string, previous: number, retry: number[]) {
  // immutable=1 would miss committed messages still in the WAL. Keep even
  // the WAL index read-only, and release the snapshot before waiting to store.
  const url = pathToFileURL(path);
  url.search = "mode=ro&readonly_shm=1";
  using db = new Database(url.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  db.exec("PRAGMA busy_timeout = 100; PRAGMA temp_store = MEMORY; PRAGMA query_only = ON");
  return db.transaction(() => {
    for (const [table, columns] of Object.entries(COLUMNS)) {
      const present = tableColumns(db, table);
      const missing = columns.find(column => !present.includes(column));
      if (missing) throw new UnsupportedSchema(`Unsupported WhatsApp for Mac database: missing ${table}.${missing}`);
    }
    const last = db.query<{ through: number }, []>("SELECT coalesce(max(Z_PK), 0) AS through FROM ZWAMESSAGE").get();
    if (!last || !Number.isSafeInteger(last.through)) throw new UnsupportedSchema("Invalid WhatsApp for Mac message row number");
    const through = last.through;
    const after = previous <= through ? previous : 0;
    const info = tableColumns(db, "ZWAMESSAGEINFO");
    const receipts = info.includes("ZMESSAGE") && info.includes("ZRECEIPTINFO");
    const since = (Date.now() - MAC_LOOKBACK_MS) / 1000 - 978307200;
    // Core Data allocates keys as messages arrive, even during catch-up.
    // Revisit recent texts (including link previews) and deletion markers by date.
    const rows = db.query<MacMessage, [number, string, number]>(`
      SELECT m.Z_PK AS _id, m.ZISFROMME AS from_me, m.ZSTANZAID AS key_id,
        CASE WHEN typeof(m.ZMESSAGEDATE) IN ('integer','real')
          THEN CAST(round((m.ZMESSAGEDATE + 978307200) * 1000) AS INTEGER) END AS timestamp,
        m.ZTEXT AS text_data, ${TEXT_MESSAGE_TYPE} AS message_type, NULL AS status,
        c.ZCONTACTJID AS chat_jid, c.ZSESSIONTYPE AS session_type,
        CASE WHEN c.ZSESSIONTYPE = 1 AND typeof(c.ZPARTNERNAME) = 'text' THEN c.ZPARTNERNAME END AS chat_subject,
        g.ZMEMBERJID AS sender_jid, m.ZMESSAGETYPE = 14 AS deleted, m.ZMESSAGEDATE >= ?3 AS recent,
        (m.Z_PK > ?1 OR m.Z_PK IN (SELECT value FROM json_each(?2))) AS fresh
        ${receipts ? `, CASE WHEN length(i.ZRECEIPTINFO) > ${MAX_RECEIPT_BYTES} THEN x'' ELSE i.ZRECEIPTINFO END AS receipt` : ""}
      FROM ZWAMESSAGE m JOIN ZWACHATSESSION c ON c.Z_PK = m.ZCHATSESSION
      LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK = m.ZGROUPMEMBER
      ${receipts ? "LEFT JOIN ZWAMESSAGEINFO i ON i.ZMESSAGE = m.Z_PK AND m.ZMESSAGEDATE >= ?3" : ""}
      WHERE (m.Z_PK > ?1 OR m.Z_PK IN (SELECT value FROM json_each(?2)) OR m.ZMESSAGEDATE >= ?3)
        AND ((m.ZMESSAGETYPE IN (0, 7) AND typeof(m.ZTEXT) = 'text' AND trim(m.ZTEXT) <> '')
          OR (m.ZMESSAGETYPE = 14 AND m.ZMESSAGEDATE >= ?3))
        AND c.ZSESSIONTYPE IN (0, 1)
    `).all(after, JSON.stringify(retry), since);
    return { rows, through, receipts };
  })();
}

function hasNewBackup(cursor: Cursor) {
  using db = openReadonlyTimelineDb();
  const backup = db.query<{ revision: number }, [string]>(
    "SELECT revision FROM whatsapp_backup_state WHERE source_account = ?",
  ).get(cursor.account);
  return (backup?.revision ?? 0) !== cursor.revision;
}

// A read receipt changes the file stamp without advancing the import cursor.
// Remember that stamp only for this process so quiet passes write nothing.
let lastRead: Cursor | undefined;

function readChanges(path: string, account: string, previous?: Cursor) {
  const stat = (name: string) => statSync(name, { bigint: true, throwIfNoEntry: false });
  const main = stat(path);
  if (!main) return { reason: "Install WhatsApp for Mac and link it to your phone" };
  // WhatsApp empties its WAL when it's idle too, so an empty one doesn't mean it's closed.
  const wal = stat(path + "-wal");
  if (!wal || !stat(path + "-shm")) return { reason: CLOSED };
  const file = `${main.dev}:${main.ino}:${main.birthtimeNs}`;
  const stamp = `${main.size}:${main.mtimeNs}:${wal.ino}:${wal.size}:${wal.mtimeNs}`;
  const cursor = previous && [lastRead, previous].find(c => c?.file === file && c.account === account);
  // A backup can restore a text whose deletion we previously had no event to mark.
  const retry = cursor && hasNewBackup(cursor) ? cursor.waiting : null;
  if (cursor?.stamp === stamp && !retry) return { unchanged: cursor };
  const { rows, through, receipts } = readChatStorage(path, cursor?.through ?? 0, retry ?? []);
  const pending = cursor && !retry && through >= cursor.through ? cursor : undefined;
  return { rows, through, file, stamp, pending, receipts, cursor };
}

/**
 * Without Full Disk Access, opening WhatsApp's file makes macOS ask the owner.
 * The open waits for the answer, which would hold up every other sync, and a
 * yes lasts only until the service restarts. This check never makes it ask.
 */
function canOpen(path: string): boolean {
  try {
    closeSync(openSync(path, "r"));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") return false;
    throw error;
  }
}

export async function syncWhatsAppMac(options: SyncOptions, path: string, protectedFile: string, isOpen: () => boolean): Promise<SyncResult> {
  const start = Date.now();
  const result = (fields: Partial<SyncResult>): SyncResult => ({
    source: SOURCE, success: true, eventsAdded: 0, eventsUpdated: 0, durationMs: Date.now() - start, ...fields,
  });
  const metadata: { unsupportedReactionSchema?: true } = {};
  const skip = (skipReason: string, details = {}) => result({ skipped: true, metadata: { skipReason, ...metadata, ...details } });
  const waitingReason = (count: number) =>
    `${count} ${count === 1 ? "message is" : "messages are"} waiting for the next WhatsApp backup to confirm chat timers`;
  const quiet = (waiting: number) => waiting
    ? skip(waitingReason(waiting), { waiting })
    : isOpen() ? skip("No new WhatsApp messages", { requests: 1 }) : skip(CLOSED);
  const app = getAppStateDb();
  const account = inboxAccount();
  if (!account) return skip("Set up one enabled WhatsApp encrypted backup inbox account first");
  if (!canOpen(protectedFile)) return skip(NO_ACCESS);

  let snapshot;
  try {
    snapshot = readChanges(path, account, getSyncState<Cursor>(app, SOURCE) ?? undefined);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return skip("WhatsApp is busy. Trying again on the next pass");
    return result({ success: false, error: error instanceof UnsupportedSchema ? error.message : "Could not read the WhatsApp for Mac database" });
  }

  if (snapshot.reason !== undefined) return skip(snapshot.reason);
  if (snapshot.unchanged !== undefined) {
    if (snapshot.unchanged.unsupportedReactionSchema) metadata.unsupportedReactionSchema = true;
    return quiet(snapshot.unchanged.waiting.length);
  }
  const { file, stamp, rows, through, pending } = snapshot;
  const finish = (pass: { waiting: number[]; revision: number; unsupportedReactionSchema?: boolean }) => {
    if (!snapshot.receipts || pass.unsupportedReactionSchema) metadata.unsupportedReactionSchema = true;
    // A backup may have run while we waited for local work. Keep the old
    // revision until all the rows waiting on that backup have been checked.
    const waiting = pass.waiting.concat(pending?.waiting ?? []);
    const revision = pending?.waiting.length ? pending.revision : pass.revision;
    const cursor: Cursor = { account, file, stamp, through, waiting, revision, ...metadata };
    if (snapshot.cursor?.through !== through || JSON.stringify(snapshot.cursor.waiting) !== JSON.stringify(waiting)) {
      setSyncState(app, SOURCE, cursor);
    }
    lastRead = cursor;
    return waiting.length;
  };
  {
    using db = openReadonlyTimelineDb();
    const plan = db.transaction(() => planMacMessages(db, rows, account))();
    if (!plan.inserts.length && !plan.updates.length) return quiet(finish(plan));
  }
  return runLocalWork(options.localWork, options.signal, () => {
    if (inboxAccount() !== account) return skip("WhatsApp backup account changed during sync");
    using db = getDb();
    const imported = importMacMessages(db, rows, { sourceAccount: account, importBatch: `${SOURCE}-${start}` });
    const { stats } = imported;
    const waiting = finish({ ...imported, unsupportedReactionSchema: stats.unsupportedReactionSchema });
    if (!stats.imported && !stats.updated) return quiet(waiting);
    return result({ eventsAdded: stats.imported, eventsUpdated: stats.updated, metadata: {
      ...metadata, notImported: stats.notImported,
      ...(waiting > 0 && { waiting, waitingReason: waitingReason(waiting) }),
    } });
  });
}

export const whatsappMacSyncSource: SyncSource = {
  name: SOURCE,
  description: "Read new texts from WhatsApp for Mac between encrypted backups. Uses the backup inbox account.",
  enabled: true,
  defaultInterval: "1m",
  async canSync() {
    return process.platform === "darwin" ? null : "WhatsApp for Mac requires macOS";
  },
  sync: options => syncWhatsAppMac(
    options,
    join(homedir(), "Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite"),
    PROTECTED_FILE,
    () => Bun.spawnSync(["/usr/bin/pgrep", "-x", "WhatsApp"]).success,
  ),
};
