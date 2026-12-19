import { randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { APP_STATE_DB_FILE } from "../db/sibling-files";
import { Database } from "../db/sqlite";
import { decryptBlob, parseMasterKey } from "../media/crypto";
import { backupObjectHash } from "./offsite-store";
import { HISTORY_TABLES } from "./schema";

const usage = "Usage: bun --no-env-file src/backup/recover.ts --out NEW_DIRECTORY [--timeline SNAPSHOT.db] [--app-state SNAPSHOT.db|SNAPSHOT.db.enc]";

function hasExpectedTables(db: Database, tables: readonly string[]) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  return tables.every(name => table.get(name));
}

function checkIntegrity(db: Database) {
  const checks = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
  if (checks.length !== 1 || checks[0].integrity_check !== "ok") throw new Error("Corrupt copy");
}

function inputs() {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: { out: { type: "string" }, timeline: { type: "string" }, "app-state": { type: "string" } },
  });
  const { out, timeline, "app-state": appState } = values;
  if (tokens.length !== Object.keys(values).length) throw new Error(usage);
  if (!out || (!timeline && !appState) || timeline === "" || appState === "") throw new Error(usage);
  return { out, timeline, appState };
}

async function recover() {
  let failure = usage;
  try {
    const { out, timeline, appState } = inputs();
    failure = "Choose a new output directory under an existing, writable directory.";
    const directory = resolve(out);
    mkdirSync(directory, { mode: 0o700 });
    const staged = new Map<string, string>();
    let published = false;
    try {
      failure = "Use local storage that supports private directory permissions.";
      if (lstatSync(directory).mode & 0o077) throw new Error(failure);
      for (const [source, file, tables] of [
        [appState, APP_STATE_DB_FILE, ["sync_state", "sync_log", "sync_sources"]],
        [timeline, "timeline.db", HISTORY_TABLES],
      ] as const) {
        if (!source) continue;
        failure = `Use a standalone backup file for ${file}, without links or SQLite sidecars.`;
        const input = lstatSync(source);
        if (!input.isFile() || input.nlink !== 1 || ["-wal", "-shm", "-journal"].some(
          suffix => lstatSync(source + suffix, { throwIfNoEntry: false }),
        )) throw new Error(failure);

        const path = join(directory, file);
        const partial = join(directory, `.${randomUUID()}.partial`);
        staged.set(path, partial);
        let decrypted: Buffer | undefined;
        if (source.endsWith(".enc")) {
          failure = "Use an encrypted app-state snapshot with its original R2 filename.";
          const hash = backupObjectHash(source);
          if (file !== APP_STATE_DB_FILE || !hash) throw new Error(failure);
          failure = "Set BACKUP_ENCRYPTION_KEY to the original backup key.";
          const key = parseMasterKey(process.env.BACKUP_ENCRYPTION_KEY, "BACKUP_ENCRYPTION_KEY");
          failure = "Cannot decrypt app state. Check the backup key, filename and downloaded file.";
          decrypted = decryptBlob(key, hash, readFileSync(source));
        }
        failure = `Could not stage ${file}. Check file permissions and free space.`;
        if (decrypted) writeFileSync(partial, decrypted, { flag: "wx", mode: 0o600 });
        else copyFileSync(source, partial, constants.COPYFILE_EXCL);
        chmodSync(partial, 0o600);

        // Both snapshot writers produce rollback-journal files. A copied WAL
        // database can pass integrity_check while missing committed writes.
        failure = `Expected a standalone SQLite snapshot for ${file}.`;
        const [writeVersion, readVersion] = await Bun.file(partial).slice(18, 20).bytes();
        if (writeVersion !== 1 || readVersion !== 1) throw new Error(failure);
        using db = new Database(partial, { readonly: true });
        db.exec("PRAGMA trusted_schema = OFF");
        failure = `Missing expected tables for ${file}. Check the input database.`;
        if (!hasExpectedTables(db, tables)) throw new Error(failure);
        failure = `${file} failed its SQLite integrity check.`;
        checkIntegrity(db);
      }

      failure = "Could not finish recovery. Use a new directory on a local filesystem with hard links.";
      for (const [path, partial] of staged) linkSync(partial, path);
      published = true;
    } finally {
      for (const partial of staged.values()) rmSync(partial, { force: true });
      if (!published) rmdirSync(directory);
    }
    console.log("Recovery complete. All requested copies passed table and SQLite integrity checks.");
  } catch {
    // SQLite and filesystem errors can contain private paths or database content.
    console.error(failure);
    process.exitCode = 1;
  }
}

if (import.meta.main) await recover();
