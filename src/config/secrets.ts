/**
 * Secrets entered in the web app, kept in secrets.json beside the env file:
 * outside the data directory the backup jobs copy, owner-only, and never read
 * back through the API. A variable still set in the environment wins.
 */

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

function writeStore(store: SecretStore): void {
  const path = secretsFilePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertPrivateDirectory(dirname(path));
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

export function setSecret(name: string, value: string, options: { origin?: string } = {}): void {
  const store = readStore();
  store[name] = {
    value,
    updatedAt: new Date().toISOString(),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
  };
  writeStore(store);
}

/** The origin a stored secret was entered for; undefined when none is stored. */
export function storedSecretOrigin(name: string): string | null | undefined {
  const stored = readStore()[name];
  return stored ? stored.origin ?? null : undefined;
}

export function deleteSecret(name: string): void {
  const store = readStore();
  if (!(name in store)) return;
  delete store[name];
  writeStore(store);
}
