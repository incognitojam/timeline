import { mkdtempSync, rmSync, statfsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { R2Config } from "../config";
import { runLocalWork } from "../jobs/local-work";
import { parseMasterKey } from "../media/crypto";
import { HISTORY_RETENTION } from "../shared/backup-status";
import type { SyncOptions } from "../sync/types";
import { HISTORY_TABLES } from "./schema";

const file = "timeline.db";
const host = "timeline";
const tag = "timeline-history";
const week = 7 * 86_400_000;

export function repositoryEnvironment(config: R2Config) {
  const { R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, BACKUP_ENCRYPTION_KEY } = process.env;
  if (config.enabled !== true || typeof config.account_id !== "string" || !/^[a-f0-9]{32}$/.test(config.account_id)
    || typeof config.bucket !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.bucket)) {
    throw new Error("Check the backup R2 account and bucket on the host");
  }
  if (!R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) throw new Error("Missing backup R2 credentials");
  return {
    RESTIC_REPOSITORY: `s3:https://${config.account_id}.r2.cloudflarestorage.com/${config.bucket}/timeline-restic`,
    RESTIC_PASSWORD: parseMasterKey(BACKUP_ENCRYPTION_KEY, "BACKUP_ENCRYPTION_KEY").toString("base64"),
    AWS_ACCESS_KEY_ID: R2_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: R2_SECRET_ACCESS_KEY,
    AWS_DEFAULT_REGION: "auto",
  };
}

function tool(name: string) {
  const path = Bun.which(name, { PATH: process.env.PATH }) ?? Bun.which(name, { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin" });
  if (!path) throw new Error(`Install ${name} on the Timeline host`);
  return path;
}

async function digest(stream: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    hash.update(chunk);
  }
  return hash.digest("hex");
}

const schemaCheck = `SELECT count(*) FROM sqlite_schema WHERE type='table'
  AND name IN ('${HISTORY_TABLES.join("','")}');
  SELECT count(*) FROM sqlite_schema WHERE name='sync_state' COLLATE NOCASE;
  SELECT EXISTS(SELECT 1 FROM events);`;
const expectedSchema = `${HISTORY_TABLES.length}\n0\n1`;

function resticId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid restic ID");
  return value;
}

function uploadedSnapshot(output: string, sizeBytes: number) {
  const summary = JSON.parse(output.slice(output.lastIndexOf("\n") + 1));
  if (summary.message_type !== "summary" || summary.total_bytes_processed !== sizeBytes) throw new Error("Incomplete upload");
  return resticId(summary.snapshot_id);
}

export async function backupHistory(
  source: string,
  repository: Record<string, string>,
  previous?: { repositoryId: string; verifiedAt: number } | null,
  { signal, localWork, guard, onVerified }: Pick<SyncOptions, "signal" | "localWork" | "guard"> & {
    onVerified?: (repositoryId: string) => void;
  } = {},
) {
  const restic = tool("restic");
  const sqlite = tool("sqlite3");
  const db = resolve(source);
  const parent = dirname(db);
  let cwd: string;
  try {
    cwd = mkdtempSync(join(parent, ".history-backup-"));
  } catch {
    throw new Error("Could not create a private history backup directory beside the database");
  }
  const copy = join(cwd, file);
  let failure = "Cannot open the history backup repository. Check restic, R2 access and repository setup.";
  try {
    // Never pass other service secrets, ambient restic overrides or raw tool diagnostics through.
    async function run(args: string[], mode: "sqlite" | "check-copy" | "restic" | "backup" | "dump" = "restic") {
      signal?.throwIfAborted();
      const local = mode === "sqlite" || mode === "check-copy";
      const command = local ? [sqlite, "-batch", "-bail", "-init", "/dev/null"] : [restic, "--no-cache"];
      if (mode === "sqlite") command.push("-readonly", "-cmd", ".timeout 30000");
      const child = Bun.spawn([...command, ...args], {
        cwd, signal, env: local ? { PATH: process.env.PATH, HOME: process.env.HOME } : repository,
        stdin: mode === "backup" ? Bun.file(copy) : "ignore",
        stdout: "pipe", stderr: "ignore",
      });
      const output = mode === "dump" ? digest(child.stdout, signal) : new Response(child.stdout).text();
      const [code, value] = await Promise.all([child.exited, output]);
      if (code !== 0) throw new Error(failure);
      return value.trim();
    }

    if (statSync(cwd).mode & 0o077) {
      failure = "History backup requires a private local directory";
      throw new Error(failure);
    }
    const config = JSON.parse(await run(["cat", "config"]));
    if (config.version !== 2) throw new Error(failure);
    const repositoryId = resticId(config.id);
    const age = previous?.repositoryId === repositoryId ? Date.now() - previous.verifiedAt : Infinity;
    const verify = !(age >= 0 && age < week);

    failure = "Could not create a consistent history snapshot. Check SQLite and free space.";
    await runLocalWork(localWork, signal, async () => {
      const space = statfsSync(parent);
      const wal = statSync(db + "-wal", { throwIfNoEntry: false });
      if (space.bavail * space.bsize < statSync(db).size + (wal?.size ?? 0) + 8 * 1024 ** 3) {
        failure = "Free space for the history database, WAL and 8 GiB of headroom is required";
        throw new Error(failure);
      }
      failure = "Could not read Timeline history. Check for a missing events table, database locks or permission errors.";
      if (await run([db, schemaCheck], "sqlite") !== expectedSchema) {
        failure = "Expected a Timeline history schema with at least one event and no app state";
        throw new Error(failure);
      }
      // Pin the WAL read snapshot so writes outside the worker don't restart the copy.
      failure = "Could not create a consistent history snapshot. Check SQLite and free space.";
      await run([db, "BEGIN; SELECT count(*) FROM sqlite_schema;", ".backup timeline.db", "COMMIT;"], "sqlite");
    });
    failure = "The snapshot is empty or failed the Timeline schema or SQLite integrity check";
    // The recovery command accepts standalone, rollback-journal snapshots only.
    const checks = await run([copy, `PRAGMA journal_mode=DELETE; PRAGMA trusted_schema=OFF; ${schemaCheck} PRAGMA integrity_check(1);`], "check-copy");
    if (checks !== `delete\n${expectedSchema}\nok`) throw new Error(failure);
    const sizeBytes = statSync(copy).size;

    failure = "Could not recheck the network before history upload";
    const skip = await guard?.();
    if (skip) return { skip };
    failure = "History upload failed. Check R2 connectivity and repository locks.";
    const output = await run(["backup", "--json", "--compression", "auto", "--stdin", "--stdin-filename", file,
      "--host", host, "--tag", tag + "-pending"], "backup");
    const snapshot = uploadedSnapshot(output, sizeBytes);

    if (verify) {
      failure = "Could not recheck the network before history verification";
      const defer = await guard?.();
      if (defer) return { skip: defer };
      failure = "History restore verification failed. Older snapshots were kept.";
      const [restored, original] = await Promise.all([
        run(["dump", snapshot, "/" + file], "dump"),
        digest(Bun.file(copy).stream(), signal),
      ]);
      if (restored !== original) throw new Error(failure);
    }

    // An interrupted or rejected upload must never take a good snapshot's retention slot.
    failure = "Could not mark the history backup complete. Older snapshots were kept.";
    await run(["tag", "--set", tag, snapshot]);
    failure = "Could not save history verification status";
    if (verify) onVerified?.(repositoryId);
    failure = "History uploaded, but restic retention failed. Check repository health and locks.";
    const { daily, weekly, monthly } = HISTORY_RETENTION;
    await run(["forget", "--host", host, "--tag", tag, "--path", "/" + file,
      "--keep-daily", String(daily), "--keep-weekly", String(weekly), "--keep-monthly", String(monthly), "--prune"]);
    return { sizeBytes, verified: verify, repositoryId };
  } catch {
    signal?.throwIfAborted();
    throw new Error(failure);
  } finally {
    try {
      rmSync(cwd, { recursive: true, force: true });
    } catch {
      throw new Error("Could not remove the temporary history snapshot. Check local file permissions.");
    }
  }
}
