#!/usr/bin/env bun
/**
 * bun run sync:once <source> — run one sync source once against scratch data.
 *
 * Application modules read host paths (~/.config/timeline, os.homedir()) as they
 * load, and Bun fixes os.homedir() at startup, so this file imports none of them.
 * It prepares a sandbox and re-runs once-main.ts in a child process, in that
 * empty directory, whose environment holds only the sandbox paths and what the
 * caller passes.
 */

import { Database } from "../db/sqlite";
import { OAUTH_TOKEN_KEYS } from "../shared/oauth-token-keys";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { APP_STATE_DB_FILE, EMBEDDINGS_DB_FILE } from "../db/sibling-files";

const USAGE = `Usage: bun run sync:once <source> [options]

Runs one sync source's canSync() and sync() in-process against a scratch
database, then prints the SyncResult, the events it changed, and sync_state.

Options:
  --sandbox <dir>      Directory for the run's HOME, config, media, and inbox.
                       Default: a fresh .sync-once/<source>-<time>/ in the repo
  --db <path>          Timeline database to use; app-state.db sits beside it.
                       Default: timeline.db in the sandbox
  --set <key=value>    Source setting, checked against its configSchema.
                       Repeat for several settings or list entries.
  --state-json <file>  JSON object of sync_state rows to write before the run,
                       keyed by sync_state.source, e.g. {"amp": {...}}
  --env <KEY=VALUE>    Pass one environment variable to the source. Repeatable.
  --env-file <file>    Load a Timeline env file (KEY=value lines) for the source.
  --home-file <path=file>  Copy file to path relative to the sandbox HOME, for
                       sources configured by files, e.g.
                       .config/timeline/github.json=./fixtures/github.json
  --config <file>      Copy file to the sandbox's config.toml. Database, media,
                       and inbox paths stay in the sandbox; inbox destinations
                       outside it are refused.
  --dry-run            Write the settings and state, then call canSync() but not
                       sync(), all against sandbox copies of the databases.
  --json               Print the report as JSON.
  --verbose            Let the source log progress.
  -h, --help           Show this help.

The source runs with HOME, config, media, and inbox inside the sandbox
directory and no other environment, so it never reads host credentials
unless they are passed with --env, --env-file, --home-file, --config,
--state-json, or --set.`;

/** Variables a source needs to run but that carry no credentials. */
const PASSTHROUGH_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "NO_COLOR", "FORCE_COLOR"];

export const EXIT_USAGE = 2;

export class UsageError extends Error {}

function parseEnvAssignment(assignment: string): [string, string] {
  const separator = assignment.indexOf("=");
  if (separator <= 0) throw new UsageError(`--env expects KEY=VALUE, got "${assignment}"`);
  return [assignment.slice(0, separator), assignment.slice(separator + 1)];
}

export function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
}

/** Follows every symlink, including a dangling one SQLite would create its target through. */
function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) return path;
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return canonical(resolve(parent, readlinkSync(path)));
  }
  return join(canonical(parent), basename(path));
}

function assertNotHostData(path: string): void {
  const home = homedir();
  for (const dir of [join(home, ".local", "share", "timeline"), join(home, ".config", "timeline")]) {
    if (isInside(canonical(path), canonical(dir))) {
      throw new UsageError(`Refusing to use ${path}: it is inside host data at ${dir}`);
    }
  }
}

/** Every database a run opens, since a sibling of a scratch database can be a link to host data. */
function databaseFiles(dbPath: string): string[] {
  return [dbPath, join(dirname(dbPath), APP_STATE_DB_FILE), join(dirname(dbPath), EMBEDDINGS_DB_FILE)];
}

/** What SQLite keeps beside a database, named after its resolved path rather than a link to it. */
const SQLITE_SUFFIXES = ["", "-wal", "-shm", "-journal"];

function assertDatabasesNotHostData(dbPath: string): void {
  for (const file of databaseFiles(dbPath)) {
    for (const suffix of SQLITE_SUFFIXES) {
      assertNotHostData(file + suffix);
      assertNotHostData(canonical(file) + suffix);
    }
  }
}

function copyDatabases(dbPath: string, targetDb: string): void {
  mkdirSync(dirname(targetDb), { recursive: true });
  const targets = databaseFiles(targetDb);
  databaseFiles(dbPath).forEach((file, index) => {
    const from = canonical(file);
    for (const suffix of SQLITE_SUFFIXES) {
      if (existsSync(from + suffix)) copyFileSync(from + suffix, targets[index] + suffix, constants.COPYFILE_FICLONE);
    }
  });
}

function assertFile(flag: string, path: string): void {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) throw new UsageError(`${flag} ${path} does not exist`);
  if (!stat.isFile()) throw new UsageError(`${flag} ${path} is not a file`);
}

function parseHomeFile(spec: string): { target: string; from: string } {
  const separator = spec.indexOf("=");
  const target = separator > 0 ? normalize(spec.slice(0, separator)) : "";
  const from = resolve(spec.slice(separator + 1));
  if (!target || isAbsolute(target) || target === ".." || target.startsWith(`..${sep}`)) {
    throw new UsageError(`--home-file expects a path inside HOME and a file, as path=file; got "${spec}"`);
  }
  assertFile("--home-file source", from);
  return { target, from };
}

function readStateFile(path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Not the parse error: it quotes the text it stopped at, which may be a credential.
    throw new UsageError(`Cannot read --state-json ${path} as JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError(`--state-json ${path} must hold a JSON object keyed by sync_state.source`);
  }
  const tokenKeys = Object.keys(parsed).filter((key) => (OAUTH_TOKEN_KEYS as readonly string[]).includes(key));
  if (tokenKeys.length > 0) {
    throw new UsageError(`--state-json can't set OAuth tokens (${tokenKeys.join(", ")}); they live in the secret store, not sync_state`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Refuses a caller's own database that still holds OAuth tokens in sync_state:
 * the run would move them into its sandbox's secret store, which is removed
 * afterwards, taking the only copy with it. A dry run works on a copy.
 */
function refuseLegacyOAuthRows(dbPath: string): void {
  const appStatePath = join(dirname(dbPath), APP_STATE_DB_FILE);
  if (!existsSync(appStatePath)) return;
  const db = new Database(appStatePath, { readonly: true });
  try {
    const hasTable = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'").get();
    if (!hasTable) return;
    const placeholders = OAUTH_TOKEN_KEYS.map(() => "?").join(", ");
    const rows = db.query(`SELECT source FROM sync_state WHERE source IN (${placeholders}) AND state != 'null'`).all(...OAUTH_TOKEN_KEYS) as { source: string }[];
    if (rows.length > 0) {
      throw new UsageError(
        `${appStatePath} still holds OAuth tokens in sync_state (${rows.map((row) => row.source).join(", ")}); ` +
          "use --dry-run, which works on a copy, or start the service on it once to move them into its secret store",
      );
    }
  } finally {
    db.close();
  }
}

/** The child's whole environment: sandbox paths, harmless passthrough, and explicit --env values. */
function buildChildEnv(sandbox: string, dbPath: string, assignments: string[]) {
  const sandboxEnv: Record<string, string> = {
    HOME: join(sandbox, "home"),
    TMPDIR: join(sandbox, "tmp"),
    TIMELINE_CONFIG: join(sandbox, "config.toml"),
    // A copy, so the secret store beside it (src/config/secrets.ts) is the sandbox's own.
    TIMELINE_ENV_FILE: join(sandbox, "env"),
    TIMELINE_DB_PATH: dbPath,
    TIMELINE_EMBEDDINGS_DB_PATH: join(dirname(dbPath), EMBEDDINGS_DB_FILE),
    TIMELINE_MEDIA_PATH: join(sandbox, "media"),
    TIMELINE_INBOX_PATH: join(sandbox, "inbox"),
  };
  const env: Record<string, string> = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const assignment of assignments) {
    const [key, value] = parseEnvAssignment(assignment);
    if (key in sandboxEnv) throw new UsageError(`--env cannot override ${key}; it points into the sandbox`);
    env[key] = value;
  }
  Object.assign(env, sandboxEnv);

  return { sandboxEnv, env };
}

function parseCliArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      sandbox: { type: "string" },
      db: { type: "string" },
      set: { type: "string", multiple: true, default: [] },
      "state-json": { type: "string" },
      env: { type: "string", multiple: true, default: [] },
      "env-file": { type: "string" },
      "home-file": { type: "string", multiple: true, default: [] },
      config: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
}

function existingFile(flag: string, path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const resolved = resolve(path);
  assertFile(flag, resolved);
  return resolved;
}

function resolveSandbox(requested: string | undefined, sourceName: string): string {
  if (requested) {
    const sandbox = resolve(requested);
    const stat = statSync(sandbox, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || readdirSync(sandbox).length > 0)) {
      throw new UsageError(`--sandbox ${sandbox} must be an empty directory or absent`);
    }
    return sandbox;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(resolve(import.meta.dir, "../.."), ".sync-once", `${sourceName}-${stamp}`);
}

/**
 * Checks a request and works out where its run goes, creating nothing; a
 * request it refuses throws UsageError.
 */
export function prepareRun(args: string[]) {
  const { values, positionals } = parseCliArgs(args);
  if (values.help) return { help: true as const };
  if (positionals.length !== 1) throw new UsageError(`Expected exactly one source name\n\n${USAGE}`);
  const [sourceName] = positionals;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(sourceName)) throw new UsageError(`Invalid source name "${sourceName}"`);

  const state = values["state-json"] ? readStateFile(resolve(values["state-json"])) : undefined;
  const envFile = existingFile("--env-file", values["env-file"]);
  const configFile = existingFile("--config", values.config);
  const homeFiles = values["home-file"].map(parseHomeFile);

  const sandbox = resolveSandbox(values.sandbox, sourceName);
  const requestedDb = values.db ? resolve(values.db) : join(sandbox, "timeline.db");
  if (statSync(requestedDb, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`--db ${requestedDb} is a directory`);
  }
  assertDatabasesNotHostData(requestedDb);
  assertNotHostData(sandbox);
  // canSync() may write, so a dry run on a caller's database works on copies of it.
  const dbPath = values["dry-run"] && values.db ? join(sandbox, "dry-run", basename(requestedDb)) : requestedDb;

  const { sandboxEnv, env } = buildChildEnv(sandbox, dbPath, values.env);
  return { help: false as const, values, sourceName, state, configFile, envFile, homeFiles, sandbox, requestedDb, dbPath, sandboxEnv, env };
}

async function main(): Promise<number> {
  const run = prepareRun(process.argv.slice(2));
  if (run.help) {
    console.log(USAGE);
    return 0;
  }
  const { values, sourceName, state, configFile, envFile, homeFiles, sandbox, requestedDb, dbPath, sandboxEnv, env } = run;

  // The sandbox was checked empty or absent, so everything in it from here is ours.
  const createdRoot = mkdirSync(sandbox, { recursive: true });
  const removeSandbox = () => {
    if (createdRoot) rmSync(values.sandbox ? createdRoot : sandbox, { recursive: true, force: true });
    else for (const entry of readdirSync(sandbox)) rmSync(join(sandbox, entry), { recursive: true, force: true });
  };

  try {
    for (const dir of ["home", "tmp", "media", "inbox"]) mkdirSync(join(sandbox, dir));
    if (dbPath !== requestedDb) copyDatabases(requestedDb, dbPath);
    else refuseLegacyOAuthRows(dbPath);
    if (configFile) copyFileSync(configFile, sandboxEnv.TIMELINE_CONFIG);
    else writeFileSync(sandboxEnv.TIMELINE_CONFIG, "");
    // Created owner-only before any byte of it is written.
    if (envFile) writeFileSync(sandboxEnv.TIMELINE_ENV_FILE, readFileSync(envFile), { mode: 0o600, flag: "wx" });
    else writeFileSync(sandboxEnv.TIMELINE_ENV_FILE, "");
    for (const { target, from } of homeFiles) {
      const to = join(sandboxEnv.HOME, target);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
  } catch (error) {
    removeSandbox();
    throw new UsageError(`Could not prepare the sandbox: ${error instanceof Error ? error.message : error}`);
  }

  console.error(`sync:once sandbox ${relative(process.cwd(), sandbox) || "."}`);
  console.error(`sync:once database ${relative(process.cwd(), dbPath)}`);

  const request = {
    source: sourceName,
    set: values.set,
    state,
    dryRun: values["dry-run"],
    json: values.json,
    verbose: values.verbose,
    callerDir: process.cwd(),
  };
  // Bun loads .env from a process's working directory. The sandbox has none, which
  // covers every Bun process the source starts; --no-env-file states it for this one.
  const childArgs = [process.execPath, "--no-env-file", join(import.meta.dir, "once-main.ts"), JSON.stringify(request)];
  let exitCode: number | undefined;
  try {
    const child = Bun.spawn(childArgs, {
      cwd: sandbox,
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    exitCode = await child.exited;
  } finally {
    // A rejected request leaves nothing behind. Otherwise the sandbox stays for
    // inspection, without its credentials: the env file copy and the secret
    // store beside it, with its lock files (src/config/secrets.ts).
    if (exitCode === EXIT_USAGE) removeSandbox();
    else {
      for (const name of readdirSync(sandbox)) {
        if (name === "env" || name.startsWith("secrets.json")) rmSync(join(sandbox, name), { force: true });
      }
    }
  }
  return exitCode;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      if (error instanceof UsageError || (error instanceof TypeError && "code" in error)) {
        console.error(`sync:once: ${error.message}`);
        process.exit(EXIT_USAGE);
      }
      throw error;
    },
  );
}
