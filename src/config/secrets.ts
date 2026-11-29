/**
 * Secrets entered in the web app, and OAuth tokens, kept in secrets.json
 * beside the env file: outside the data directory the backup jobs copy,
 * owner-only, and never read back through the API. For a secret a source
 * declares, a variable still set in the environment wins.
 */

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "../db/sqlite";
import { isPlainJsonObject } from "../shared/guards";
import { resolveEnvFilePath } from "./index";

interface StoredSecret {
  value: string;
  updatedAt: string;
  /** The origin of the server the secret was entered for, when it is sent to one. */
  origin?: string;
}

type SecretStore = Record<string, StoredSecret>;

export interface SecretStatus {
  /** Where the value in use comes from, or null when there is none. */
  source: "environment" | "store" | null;
  updatedAt: string | null;
  origin: string | null;
}

export function secretsFilePath(): string {
  return join(dirname(resolveEnvFilePath()), "secrets.json");
}

function environmentValue(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

// Another account able to write the directory could replace the file. Group
// write is allowed: with a umask of 002, as on many Linux systems, a user's
// directories are group-writable by that user's own group.
function assertPrivateDirectory(directory: string): void {
  const stat = statSync(directory);
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o002) !== 0) {
    throw new Error(`${directory} must belong to this user and not be writable by others, to hold secrets.json`);
  }
}

// Errors name the file, never its contents: JSON.parse messages quote the
// text they stopped at, and a damaged file may hold a value where a name goes.
function readStore(): SecretStore {
  const path = secretsFilePath();
  if (!existsSync(path)) return {};
  assertPrivateDirectory(dirname(path));
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} must be readable only by its owner (chmod 600)`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  const secrets = isPlainJsonObject(parsed) ? parsed.secrets : undefined;
  if (!isPlainJsonObject(parsed) || parsed.version !== 1 || !isPlainJsonObject(secrets)) {
    throw new Error(`${path} is not a version 1 secrets file`);
  }
  for (const entry of Object.values(secrets)) {
    if (
      !isPlainJsonObject(entry) ||
      typeof entry.value !== "string" ||
      typeof entry.updatedAt !== "string" ||
      Number.isNaN(Date.parse(entry.updatedAt)) ||
      (entry.origin !== undefined && typeof entry.origin !== "string")
    ) {
      throw new Error(`${path} has an invalid entry`);
    }
  }
  return secrets as SecretStore;
}

// Holders keep the lock for one read-modify-write; waiting a minute leaves a
// writer holding a just-rotated refresh token time to save it.
const LOCK_WAIT_MS = 60_000;
let lockDepth = 0;

/**
 * Runs a read-modify-write of the store holding an exclusive SQLite lock on a
 * file beside it, so the API, the scheduler worker and command-line processes
 * don't lose each other's writes. The operating system releases the lock if
 * its holder dies. Nested calls in one thread run inside the outer lock.
 */
export function withStoreLock<T>(update: () => T): T {
  if (lockDepth > 0) {
    lockDepth++;
    try {
      return update();
    } finally {
      lockDepth--;
    }
  }
  const path = `${secretsFilePath()}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // The file holds no data; it only carries the lock.
  const lock = new Database(path, { create: true });
  try {
    lock.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
    lock.exec("BEGIN EXCLUSIVE");
    lockDepth = 1;
    try {
      return update();
    } finally {
      lockDepth = 0;
      lock.exec("COMMIT");
    }
  } finally {
    lock.close();
  }
}

function writeStore(store: SecretStore): void {
  const path = secretsFilePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertPrivateDirectory(dirname(path));
  // Writes happen under the lock, so any temporary file here was left by a
  // writer that died; it holds every secret, so don't leave it lying around.
  for (const entry of readdirSync(dirname(path))) {
    if (/^\.secrets\.json\..+\.tmp$/.test(entry)) rmSync(join(dirname(path), entry), { force: true });
  }
  const temporary = join(dirname(path), `.secrets.json.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify({ version: 1, secrets: store }, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    // The rename is durable only once the directory is synced; callers delete
    // other copies of what they write once this returns.
    const directory = openSync(dirname(path), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * The secret's value: the environment's, else the stored one. A stored secret
 * entered for a server is returned only for that server's origin.
 */
export function getSecret(name: string, options: { origin?: string } = {}): string | undefined {
  const fromEnvironment = environmentValue(name);
  if (fromEnvironment !== undefined) return fromEnvironment;
  const stored = readStore()[name];
  if (!stored || stored.origin !== options.origin) return undefined;
  return stored.value;
}

export function getSecretStatus(name: string, options: { origin?: string } = {}): SecretStatus {
  if (environmentValue(name) !== undefined) return { source: "environment", updatedAt: null, origin: null };
  const stored = readStore()[name];
  if (!stored || stored.origin !== options.origin) return { source: null, updatedAt: null, origin: null };
  return { source: "store", updatedAt: stored.updatedAt, origin: stored.origin ?? null };
}

export function isSecretFromEnvironment(name: string): boolean {
  return environmentValue(name) !== undefined;
}

export function setSecret(name: string, value: string, options: { origin?: string; updatedAt?: string } = {}): void {
  // readStore refuses a file with an unreadable date, so never write one.
  if (options.updatedAt !== undefined && Number.isNaN(Date.parse(options.updatedAt))) {
    throw new Error(`Refusing to store ${name} with an invalid time`);
  }
  withStoreLock(() => {
    const store = readStore();
    store[name] = {
      value,
      updatedAt: options.updatedAt ?? new Date().toISOString(),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    };
    writeStore(store);
  });
}

/** The stored value and when it was written, ignoring the environment: for secrets no variable supplies, such as OAuth tokens. */
export function getStoredSecret(name: string): { value: string; updatedAt: string } | undefined {
  const stored = readStore()[name];
  return stored && { value: stored.value, updatedAt: stored.updatedAt };
}

/** Stored names starting with `prefix`. */
export function storedSecretNames(prefix: string): string[] {
  return Object.keys(readStore()).filter((name) => name.startsWith(prefix));
}

/** The origin a stored secret was entered for; undefined when none is stored. */
export function storedSecretOrigin(name: string): string | null | undefined {
  const stored = readStore()[name];
  return stored ? stored.origin ?? null : undefined;
}

export function deleteSecret(name: string): void {
  withStoreLock(() => {
    const store = readStore();
    if (!(name in store)) return;
    delete store[name];
    writeStore(store);
  });
}
