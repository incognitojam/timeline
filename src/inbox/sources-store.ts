/**
 * Inbox sources in app-state.db.
 *
 * config.toml's [inbox.sources.*] sections are copied into `inbox_sources` once,
 * the first time the service starts with this table, and are ignored after that.
 * config.toml is never written. Until the copy has happened (a first start that
 * failed, or a CLI run before the service has started), the TOML sections stay
 * in use, so a source is never lost between the two.
 */

import type { BigIntStats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { resolveSourcePath } from "../config";
import type { InboxSourceConfig, ServiceConfig } from "../config/types";
import type { Database } from "../db/sqlite";
import { isHiddenInboxFile } from "./filename";
import type { StatementLayout, StatementSettings } from "../platforms/bank/shared/statement";
import { inboxParser } from "./process";

/** app_settings key whose presence means the TOML sections have been copied. */
export const INBOX_SOURCES_IMPORTED_KEY = "inbox_sources_imported_at";

export interface InboxSourceRow {
  name: string;
  config: InboxSourceConfig;
  createdAt: string;
  updatedAt: string;
}

type Logger = Pick<typeof console, "log" | "warn">;

export function inboxSourcesImported(db: Database): boolean {
  return db.prepare("SELECT 1 FROM app_settings WHERE key = ?").get(INBOX_SOURCES_IMPORTED_KEY) !== null;
}

export function listInboxSourceRows(db: Database): InboxSourceRow[] {
  const rows = db.prepare("SELECT name, config, created_at, updated_at FROM inbox_sources ORDER BY name").all() as {
    name: string;
    config: string;
    created_at: string;
    updated_at: string;
  }[];
  return rows.map((row) => ({
    name: row.name,
    config: JSON.parse(row.config) as InboxSourceConfig,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function getInboxSourceRow(db: Database, name: string): InboxSourceRow | null {
  return listInboxSourceRows(db).find((row) => row.name === name) ?? null;
}

/** Gives an event's account the name its owner uses, when that isn't what the event is stored under. */
export type AccountNamer = (event: { source: string; source_account: string | null }) => string | null;

/** See `InboxSourceConfig.accountName`. */
export function accountNamer(db: Database): AccountNamer {
  const names = new Map(listInboxSourceRows(db).flatMap(({ config }) =>
    config.accountName ? [[`${inboxParser(config.parser)?.eventSource} ${config.account}`, config.accountName] as const] : []));
  return ({ source, source_account }) => names.get(`${source} ${source_account}`) ?? null;
}

/**
 * The sources in force: the stored rows once the TOML sections have been
 * copied, otherwise the TOML sections themselves.
 */
export function resolveInboxSources(
  db: Database,
  tomlSources: Record<string, InboxSourceConfig>,
): Record<string, InboxSourceConfig> {
  if (!inboxSourcesImported(db)) return tomlSources;
  return Object.fromEntries(listInboxSourceRows(db).map((row) => [row.name, row.config]));
}

/** `config` with its inbox sources replaced by the ones in force. */
export function withInboxSources<T extends Pick<ServiceConfig, "inbox">>(db: Database, config: T): T {
  return { ...config, inbox: { ...config.inbox, sources: resolveInboxSources(db, config.inbox.sources) } };
}

/**
 * Copies the TOML sections into the table, once. The rows and the marker are
 * written in one transaction, so a failed or interrupted copy leaves neither
 * and the next start tries again. Afterwards, TOML sections only earn a warning.
 */
export function importTomlInboxSourcesOnce(
  db: Database,
  tomlSources: Record<string, InboxSourceConfig>,
  logger: Logger = console,
): { imported: number; ignoredTomlSections: boolean } {
  const names = Object.keys(tomlSources);
  const result = db.transaction(() => {
    if (inboxSourcesImported(db)) return { imported: 0, ignoredTomlSections: names.length > 0 };
    const insert = db.prepare("INSERT INTO inbox_sources (name, config) VALUES (?, ?)");
    for (const name of names) insert.run(name, JSON.stringify(tomlSources[name]));
    db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))")
      .run(INBOX_SOURCES_IMPORTED_KEY, JSON.stringify(new Date().toISOString()));
    return { imported: names.length, ignoredTomlSections: false };
  }).immediate();
  if (result.ignoredTomlSections) {
    logger.warn(
      "WARNING: config.toml still contains [inbox.sources.*] sections, but inbox sources now live in app-state.db " +
        "and are edited on the Sync page. Those TOML sections are ignored; delete them after checking the Sync page.",
    );
  } else if (names.length > 0) {
    logger.log(`Imported ${names.length} [inbox.sources.*] section(s) into app-state.db inbox_sources`);
  }
  return result;
}

/**
 * Whether saving a source makes the watcher sweep its folder now: the source is
 * new, newly enabled, or reads different files.
 */
export function inboxSourceNeedsSweep(before: InboxSourceConfig | undefined, after: InboxSourceConfig): boolean {
  if (after.enabled === false) return false;
  if (!before || before.enabled === false) return true;
  return before.type !== after.type || before.local !== after.local || before.remote !== after.remote ||
    before.parser !== after.parser || JSON.stringify(before.patterns ?? null) !== JSON.stringify(after.patterns ?? null);
}

export function insertInboxSource(db: Database, name: string, config: InboxSourceConfig): InboxSourceRow {
  db.prepare("INSERT INTO inbox_sources (name, config) VALUES (?, ?)").run(name, JSON.stringify(config));
  const row = getInboxSourceRow(db, name);
  if (!row) throw new Error(`Inbox source "${name}" was not stored`);
  return row;
}

/**
 * Replaces a source's settings if nobody changed them since `expectedUpdatedAt`;
 * null when they did. How to read a bank account's statements stays as it is
 * now, since an import may have saved it meanwhile, until the parser changes.
 */
export function updateInboxSource(
  db: Database,
  name: string,
  config: InboxSourceConfig,
  expectedUpdatedAt: string,
): InboxSourceRow | null {
  const changed = db.prepare(
    `UPDATE inbox_sources SET config = iif(config -> '$.statement' IS NULL OR config ->> '$.parser' IS NOT ?1 ->> '$.parser', ?1, json_set(?1, '$.statement', config -> '$.statement')), updated_at = max(
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds')
     )
     WHERE name = ?2 AND updated_at = ?3`,
  ).run(JSON.stringify(config), name, expectedUpdatedAt);
  return changed.changes === 0 ? null : getInboxSourceRow(db, name);
}

/**
 * Saves how to read a bank account's statements, if the source hasn't changed
 * since `expectedUpdatedAt`. Its version stays, since nothing the form edits did.
 */
export function saveStatementSettings(db: Database, name: string, statement: StatementSettings, expectedUpdatedAt: string): boolean {
  return db.prepare("UPDATE inbox_sources SET config = json_set(config, '$.statement', json(?)) WHERE name = ? AND updated_at = ?")
    .run(JSON.stringify(statement), name, expectedUpdatedAt).changes > 0;
}

/** Saves what an import settled about reading the account's statements. Returns false when someone has chosen another layout since `before`. */
export function saveSettledLayout(db: Database, name: string, before: StatementLayout, after: StatementLayout): boolean {
  return db.prepare("UPDATE inbox_sources SET config = json_set(config, '$.statement.layout', json(?)) WHERE name = ? AND config -> '$.statement.layout' = json(?)")
    .run(JSON.stringify(after), name, JSON.stringify(before)).changes > 0;
}

/** Whether any file has been imported under this source name. */
export function inboxSourceHasImports(db: Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM processed_files WHERE source = ? LIMIT 1").get(name) !== null;
}

/** Whether an import job for this source is running now. */
export function inboxSourceImporting(db: Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM jobs WHERE kind = 'inbox-process' AND source = ? AND status = 'running' LIMIT 1").get(name) !== null;
}

// Folders

interface FolderIdentity {
  /** The path with every existing part resolved through symlinks. */
  path: string;
  /** Present when the folder exists. */
  stats?: BigIntStats;
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

/** Resolves the nearest existing ancestor, so a folder still to be created compares correctly. */
async function folderIdentity(path: string): Promise<FolderIdentity> {
  const absolute = resolve(path);
  const real = await realpath(absolute).catch(missing);
  if (real) return { path: real, stats: await stat(real, { bigint: true }) };
  const parent = dirname(absolute);
  if (parent === absolute) return { path: absolute };
  const base = await folderIdentity(parent);
  return { path: join(base.path, absolute.slice(parent.length + (parent.endsWith(sep) ? 0 : 1))) };
}

function contains(outer: string, inner: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/**
 * Whether two folders are the same or one holds the other. Comparing filesystem
 * identities also catches symlinks and case-insensitive aliases.
 */
async function foldersOverlap(a: FolderIdentity, b: FolderIdentity): Promise<boolean> {
  // Paths compare without case too: macOS folders usually ignore it, and a
  // folder still to be created has no identity to compare.
  const [pathA, pathB] = [a.path.toLowerCase(), b.path.toLowerCase()];
  if (contains(pathA, pathB) || contains(pathB, pathA)) return true;
  return a.stats !== undefined && b.stats !== undefined && a.stats.dev === b.stats.dev && a.stats.ino === b.stats.ino;
}

/**
 * The other sources whose folder is, holds or sits inside this source's folder.
 * With `existingOnly`, a source whose folder doesn't exist yet never overlaps.
 */
export async function overlappingInboxSources(
  config: Pick<ServiceConfig, "inbox">,
  name: string,
  source: Pick<InboxSourceConfig, "local">,
  options: { existingOnly?: boolean } = {},
): Promise<string[]> {
  const folder = await folderIdentity(resolveSourcePath(config as ServiceConfig, source as InboxSourceConfig));
  const overlapping: string[] = [];
  for (const [otherName, other] of Object.entries(config.inbox.sources)) {
    if (otherName === name) continue;
    const otherFolder = await folderIdentity(resolveSourcePath(config as ServiceConfig, other));
    if (options.existingOnly && !otherFolder.stats) continue;
    if (await foldersOverlap(folder, otherFolder)) overlapping.push(otherName);
  }
  return overlapping;
}

/** Counts the files in a source's folder that an import would pick up. */
export async function countInboxFiles(folder: string, patterns: string[]): Promise<number> {
  const exists = await stat(folder).catch(missing);
  if (!exists?.isDirectory()) return 0;
  const files = new Set<string>();
  for (const pattern of patterns) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: folder, absolute: true, onlyFiles: true })) {
      if (!isHiddenInboxFile(file)) files.add(file);
    }
  }
  return files.size;
}

// Validation

export class InboxSourceError extends Error {
  constructor(
    message: string,
    readonly field: string,
    readonly status: 400 | 409 = 400,
  ) {
    super(message);
  }
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Names a new source can't take because the web app's routes use them. */
const RESERVED_NAMES = new Set(["new"]);

export function validateNewInboxSourceName(name: unknown, existing: readonly string[]): string {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw new InboxSourceError("Use lowercase letters, digits and hyphens, starting with a letter or digit", "name");
  }
  if (RESERVED_NAMES.has(name)) throw new InboxSourceError(`"${name}" is reserved; choose another name`, "name");
  if (existing.includes(name)) throw new InboxSourceError(`A source named "${name}" already exists`, "name", 409);
  return name;
}

export interface InboxSourceFields {
  type: "local" | "rclone";
  local: string;
  remote?: string;
  parser: string;
  account?: string;
  patterns?: string[];
  enabled: boolean;
}

function requireString(value: unknown, field: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new InboxSourceError(`${label} is required`, field);
  return value.trim();
}

function parseRemote(type: InboxSourceFields["type"], value: unknown): string | undefined {
  if (type === "local") {
    if (value !== undefined && value !== null && value !== "") throw new InboxSourceError("Only an rclone source has a remote", "remote");
    return undefined;
  }
  const remote = requireString(value, "remote", "Remote");
  if (!/^[^:/\s-][^:]*:/.test(remote)) {
    throw new InboxSourceError('Write the remote as name:path, like "gdrive:SMS Backup"', "remote");
  }
  return remote;
}

function parsePatterns(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((pattern) => typeof pattern !== "string")) {
    throw new InboxSourceError("Patterns must be a list of text", "patterns");
  }
  const patterns = (value as string[]).map((pattern) => pattern.trim()).filter(Boolean);
  if (patterns.some((pattern) => pattern.includes("..") || pattern.startsWith("/"))) {
    throw new InboxSourceError("A pattern matches names inside the folder; it can't start with / or contain ..", "patterns");
  }
  return patterns;
}

/** Parses the editable fields from a request body, without touching the filesystem. */
export function parseInboxSourceFields(body: Record<string, unknown>): InboxSourceFields {
  const type = body.type;
  if (type !== "local" && type !== "rclone") throw new InboxSourceError('Type must be "local" or "rclone"', "type");
  const parser = requireString(body.parser, "parser", "Parser");
  if (!inboxParser(parser)) throw new InboxSourceError(`Unknown parser: ${parser}`, "parser");
  const account = body.account ?? undefined;
  if (account !== undefined && typeof account !== "string") throw new InboxSourceError("Account must be text", "account");
  const enabled = body.enabled ?? true;
  if (typeof enabled !== "boolean") throw new InboxSourceError("Enabled must be true or false", "enabled");
  requireString(body.local, "local", "Folder");
  // As given, untrimmed: a folder copied from config.toml is compared with it exactly.
  const local = body.local as string;
  const remote = parseRemote(type, body.remote);
  const patterns = parsePatterns(body.patterns);
  return {
    type,
    local,
    ...(remote === undefined ? {} : { remote }),
    parser,
    ...(account === undefined ? {} : { account: account.trim() }),
    ...(patterns === undefined ? {} : { patterns }),
    enabled,
  };
}

/** Applies the parser's account rule, returning the account to store. */
export async function checkInboxAccount(parser: string, account: string | undefined): Promise<string | undefined> {
  const definition = inboxParser(parser);
  if (!definition) throw new InboxSourceError(`Unknown parser: ${parser}`, "parser");
  const value = account?.trim() || undefined;
  if (definition.account === "unused") {
    if (value) throw new InboxSourceError("This parser doesn't use an account; leave it blank", "account");
    return undefined;
  }
  if (!value) {
    if (definition.account === "required") throw new InboxSourceError("This parser needs an account", "account");
    return undefined;
  }
  if (!definition.validateAccount) return value;
  try {
    return await definition.validateAccount(value);
  } catch (error) {
    throw new InboxSourceError(error instanceof Error ? error.message : String(error), "account");
  }
}

/** A folder name for a source's folder inside the inbox: no path, no leading dot. */
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;

/**
 * Refuses any folder but a new or existing subfolder of the inbox. Saving a
 * source lets the browser upload files into its folder, the archive move files
 * out of it, and an rclone pull delete files in it that the remote lacks, so a
 * folder chosen here is always one the inbox owns. Within the inbox it still
 * can't be, or hold, the archive, data or media folder, or another source's.
 * Sources copied from config.toml keep their folders until the folder changes.
 */
export async function checkInboxFolder(
  config: Pick<ServiceConfig, "inbox" | "database" | "media">,
  name: string,
  local: string,
): Promise<void> {
  if (!FOLDER_NAME.test(local) || local.endsWith(".") || local.endsWith(" ")) {
    throw new InboxSourceError(`Give a folder name, such as whatsapp; it is a folder in ${config.inbox.base_path}`, "local");
  }
  const entry = join(config.inbox.base_path, local);
  // A link could lead anywhere, including back to the inbox itself, or later.
  const linked = await lstat(entry).then((stats) => stats.isSymbolicLink(), (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    if (error.code === "ENOTDIR") throw new InboxSourceError("A file is in the way of this folder; choose another name", "local");
    throw error;
  });
  if (linked) throw new InboxSourceError("That name is a link in the inbox, not a folder; choose another", "local");
  const folder = await folderIdentity(entry);
  if (folder.stats && !folder.stats.isDirectory()) throw new InboxSourceError("That name is a file in the inbox, not a folder; choose another", "local");

  const guarded: [string, string][] = [
    [dirname(resolve(config.database.path)), "Timeline's data folder"],
    [config.media.path, "the media folder"],
  ];
  if (config.inbox.archive_path) guarded.push([config.inbox.archive_path, "the archive folder"]);
  for (const [path, label] of guarded) {
    if (await foldersOverlap(folder, await folderIdentity(path))) {
      throw new InboxSourceError(`This folder would include ${label}; choose another`, "local");
    }
  }

  const overlapping = await overlappingInboxSources(config, name, { local });
  if (overlapping.length > 0) {
    throw new InboxSourceError(`This folder overlaps the folder of ${overlapping.map((other) => `"${other}"`).join(", ")}`, "local");
  }
}
