import { type Context, Hono } from "hono";
import { loadConfig, resolveSourcePath } from "../config";
import type { InboxSourceConfig, ServiceConfig } from "../config/types";
import { getAppStateDb } from "../db/app-state";
import type { QueryExecutor } from "../db/pool";
import { inboxParser, listInboxParsers } from "../inbox/process";
import {
  checkInboxAccount,
  checkInboxFolder,
  countInboxFiles,
  getInboxSourceRow,
  type InboxSourceFields,
  InboxSourceError,
  inboxSourceHasImports,
  inboxSourceImporting,
  inboxSourceNeedsSweep,
  inboxSourcesImported,
  insertInboxSource,
  listInboxSourceRows,
  parseInboxSourceFields,
  resolveInboxSources,
  updateInboxSource,
  validateNewInboxSourceName,
} from "../inbox/sources-store";
import { isPlainJsonObject } from "../shared/guards";
import { getInboxReloadError, notifyInboxConfigChanged } from "./service-control";
import { listJobs } from "../jobs/store";
import { canCollectClaudeExports, collectingClaudeExport, getStartupConfig } from "./status";

/**
 * [inbox] as the running watcher sees it: the service's startup config, or
 * config.toml when the API runs on its own. Sources come from resolveInboxSources.
 */
async function inboxBaseConfig(): Promise<ServiceConfig> {
  return getStartupConfig() ?? (await loadConfig());
}

function serializeSource(config: ServiceConfig, name: string, source: InboxSourceConfig, updatedAt: string | null) {
  return {
    name,
    type: source.type,
    local: source.local,
    remote: source.remote ?? null,
    parser: source.parser,
    account: accountOf(source) ?? null,
    sourceAccount: source.account ?? null,
    patterns: source.patterns ?? null,
    enabled: source.enabled !== false,
    folder: resolveSourcePath(config, source),
    updatedAt,
    accountLocked: !inboxParser(source.parser)?.namesAccounts && inboxSourceHasImports(getAppStateDb(), name),
  };
}

/** The account as its owner knows it. */
function accountOf(source: InboxSourceConfig): string | undefined {
  return source.accountName ?? source.account;
}

const comparable = (name: string | undefined) => name?.normalize("NFKC").toLowerCase();

/**
 * Refuses a name that another account of the same kind has, or is stored under,
 * so two never look alike. The source's own name must be free too, as its
 * events are stored under it.
 */
function checkAccountName(sources: Record<string, InboxSourceConfig>, name: string, parser: string, account: string | undefined): void {
  if (!inboxParser(parser)?.namesAccounts || !account) return;
  const others = Object.entries(sources).filter(([other, source]) => other !== name && source.parser === parser).map(([, source]) => source);
  if (others.some((source) => [accountOf(source), source.account].some((used) => comparable(used) === comparable(account)))) {
    throw new InboxSourceError(`You already have an account called "${account}"`, "account", 409);
  }
  if (others.some((source) => source.account === name)) throw new InboxSourceError(`Another account's transactions are stored under "${name}"; choose another name`, "name", 409);
}

/** An account as compared for changes: trimmed, with blank as none. */
function blank(account: string | undefined): string | undefined {
  return account?.trim() || undefined;
}

function refuse(c: Context, error: InboxSourceError) {
  return c.json({ error: error.message, field: error.field }, error.status);
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  const body = await c.req.json().catch(() => null);
  return isPlainJsonObject(body) ? (body as Record<string, unknown>) : null;
}

/**
 * Asks for confirmation before a save makes the watcher import, and archive,
 * files already in the folder, or, for an rclone source, delete what it imports
 * from the remote. Returns a response when the count isn't confirmed.
 */
async function confirmExistingFiles(
  c: Context,
  config: ServiceConfig,
  source: InboxSourceConfig,
  confirmed: unknown,
): Promise<Response | null> {
  if (!config.inbox.archive_path || source.enabled === false) return null;
  const count = await countInboxFiles(resolveSourcePath(config, source), source.patterns ?? ["*"]);
  const deletesFromRemote = source.type === "rclone";
  if ((count === 0 && !deletesFromRemote) || confirmed === count) return null;
  return c.json({
    error: count > 0
      ? `${count} ${count === 1 ? "file" : "files"} in this folder will be imported and moved to the archive`
      : "Each file this source imports will be moved to the archive and deleted from the rclone remote",
    field: "confirmFiles",
    count,
    archivePath: config.inbox.archive_path,
    deletesFromRemote,
  }, 409);
}

function withFields(name: string, base: InboxSourceConfig | Record<string, never>, fields: InboxSourceFields, account: string | undefined): InboxSourceConfig {
  const next: InboxSourceConfig = { ...base, type: fields.type, local: fields.local, parser: fields.parser, enabled: fields.enabled };
  delete next.remote;
  delete next.account;
  delete next.accountName;
  delete next.patterns;
  if (base.parser !== fields.parser) delete next.statement;
  if (fields.remote !== undefined) next.remote = fields.remote;
  if (inboxParser(fields.parser)?.namesAccounts) {
    next.account = (base.parser === fields.parser ? base.account : undefined) ?? name;
    next.accountName = account;
  } else if (account !== undefined) next.account = account;
  if (fields.patterns !== undefined && fields.patterns.length > 0) next.patterns = fields.patterns;
  return next;
}

/**
 * A stored source with the form's fields applied. Unchanged fields keep their
 * stored values, even ones today's rules would refuse, so saving one change
 * never trips over another.
 */
async function editedSource(
  config: ServiceConfig,
  name: string,
  before: InboxSourceConfig,
  body: Record<string, unknown>,
): Promise<InboxSourceConfig> {
  const fields = parseInboxSourceFields(body);
  if (fields.parser !== before.parser && inboxParser(before.parser)?.namesAccounts && inboxSourceHasImports(getAppStateDb(), name)) {
    throw new InboxSourceError("This source names an account that has transactions, so its parser can't change. Add a new source instead.", "parser", 409);
  }
  const keepsAccount = fields.parser === before.parser && (fields.account === undefined || blank(fields.account) === blank(accountOf(before)));
  const account = keepsAccount ? accountOf(before) : await checkInboxAccount(fields.parser, fields.account);
  if (!keepsAccount) checkAccountName(config.inbox.sources, name, fields.parser, account);
  // Renaming an account moves nothing: its events are stored under the source's own name.
  const renames = fields.parser === before.parser && inboxParser(before.parser)?.namesAccounts === true;
  if (!renames && blank(account) !== blank(accountOf(before)) && inboxSourceImporting(getAppStateDb(), name)) {
    throw new InboxSourceError("This source is importing a file now; change its account once that has finished", "account", 409);
  }
  if (!renames && blank(account) !== blank(accountOf(before)) && inboxSourceHasImports(getAppStateDb(), name)) {
    throw new InboxSourceError(
      "The account can't change once this source has imported a file: later files would land under a second account. Add a new source for the other account.",
      "account",
      409,
    );
  }
  if (fields.local !== before.local || fields.type !== before.type) await checkInboxFolder(config, name, fields.local);
  return withFields(name, before, fields, account);
}

function changesDestination(before: InboxSourceConfig, after: InboxSourceConfig) {
  return before.account !== after.account || before.local !== after.local || before.parser !== after.parser;
}

let saving: Promise<unknown> = Promise.resolve();

/**
 * Runs saves one at a time, so two saves can't both check a folder against the
 * same list of sources and then both claim it, or write over each other.
 */
export function oneAtATime(save: () => Promise<Response>): Promise<Response> {
  const run = saving.then(save);
  saving = run.catch(() => {});
  return run;
}

const NOT_IMPORTED =
  "Inbox sources are still read from config.toml because the service couldn't move them into app-state.db at startup. Check the service log, then restart the service.";

export function createInboxSourceRoutes(timelineDb: QueryExecutor) {
  return new Hono()
    .get("/api/inbox/sources", async (c) => {
      const config = await inboxBaseConfig();
      const db = getAppStateDb();
      const imported = inboxSourcesImported(db);
      const updatedAt = new Map(imported ? listInboxSourceRows(db).map((row) => [row.name, row.updatedAt]) : []);
      // A config.toml being edited may not parse; the list doesn't depend on it.
      const tomlSources = await loadConfig().then((toml) => toml.inbox.sources, () => ({}));
      const sources = resolveInboxSources(db, config.inbox.sources);
      return c.json({
        imported,
        ignoredTomlSections: imported && Object.keys(tomlSources).length > 0,
        reloadError: getInboxReloadError(),
        basePath: config.inbox.base_path,
        archivePath: config.inbox.archive_path ?? null,
        watchEnabled: config.inbox.watch_enabled,
        claudeDownloads: canCollectClaudeExports(),
        parsers: listInboxParsers(),
        sources: Object.entries(sources)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, source]) => serializeSource(config, name, source, updatedAt.get(name) ?? null)),
      });
    })

    // Accounts already in the timeline for a parser's events, to suggest in the form.
    .get("/api/inbox/accounts", async (c) => {
      const parserName = c.req.query("parser") ?? "";
      const parser = inboxParser(parserName);
      if (!parser) return c.json({ error: `Unknown parser: ${parserName}` }, 400);
      if (!parser.eventSource || parser.account === "unused" || parser.namesAccounts) return c.json({ accounts: [] });
      const rows = await timelineDb.query<{ source_account: string }>(
        "SELECT DISTINCT source_account FROM events WHERE source = ? AND source_account IS NOT NULL AND source_account <> '' ORDER BY source_account",
        parser.eventSource,
      );
      const accounts: string[] = [];
      if (parserName === "spotify-history") {
        const { getStoredAccountName } = await import("../platforms/spotify/parser-api");
        const label = getStoredAccountName();
        if (label) accounts.push(label);
      }
      for (const { source_account } of rows) {
        try {
          accounts.push((await checkInboxAccount(parserName, source_account)) ?? source_account);
        } catch {
          // Only accounts the parser would accept.
        }
      }
      return c.json({ accounts: [...new Set(accounts)] });
    })

    .post("/api/inbox/sources", (c) => oneAtATime(async () => {
      const db = getAppStateDb();
      if (!inboxSourcesImported(db)) return c.json({ error: NOT_IMPORTED }, 409);
      const body = await readBody(c);
      if (!body) return c.json({ error: "Expected JSON object body" }, 400);
      const base = await inboxBaseConfig();
      const config = { ...base, inbox: { ...base.inbox, sources: resolveInboxSources(db, base.inbox.sources) } };
      let source: InboxSourceConfig;
      let name: string;
      try {
        name = validateNewInboxSourceName(body.name, Object.keys(config.inbox.sources));
        const fields = parseInboxSourceFields(body);
        const account = await checkInboxAccount(fields.parser, fields.account);
        checkAccountName(config.inbox.sources, name, fields.parser, account);
        await checkInboxFolder(config, name, fields.local);
        const patterns = fields.patterns ?? inboxParser(fields.parser)?.defaultPatterns;
        source = withFields(name, {}, { ...fields, patterns }, account);
      } catch (error) {
        if (error instanceof InboxSourceError) return refuse(c, error);
        throw error;
      }
      const unconfirmed = await confirmExistingFiles(c, config, source, body.confirmFiles);
      if (unconfirmed) return unconfirmed;
      let row;
      try {
        row = insertInboxSource(db, name, source);
      } catch (error) {
        if (error instanceof Error && /UNIQUE/.test(error.message)) {
          return refuse(c, new InboxSourceError(`A source named "${name}" already exists`, "name", 409));
        }
        throw error;
      }
      notifyInboxConfigChanged();
      return c.json(serializeSource(config, row.name, row.config, row.updatedAt), 201);
    }))

    .patch("/api/inbox/sources/:name", (c) => oneAtATime(async () => {
      const db = getAppStateDb();
      if (!inboxSourcesImported(db)) return c.json({ error: NOT_IMPORTED }, 409);
      const name = c.req.param("name");
      const body = await readBody(c);
      if (!body) return c.json({ error: "Expected JSON object body" }, 400);
      if (body.name !== undefined && body.name !== name) {
        return refuse(c, new InboxSourceError(
          "A source keeps its name: its import history and upload tokens refer to it. Add a new source instead.",
          "name",
        ));
      }
      const row = getInboxSourceRow(db, name);
      if (!row) return c.json({ error: `Unknown inbox source: ${name}` }, 404);
      if (typeof body.expectedUpdatedAt !== "string") {
        return refuse(c, new InboxSourceError("expectedUpdatedAt is required", "expectedUpdatedAt"));
      }
      const stale = () => refuse(c, new InboxSourceError(
        "This source was changed somewhere else since you opened it. Reload to see the change.",
        "expectedUpdatedAt",
        409,
      ));
      if (body.expectedUpdatedAt !== row.updatedAt) return stale();

      const base = await inboxBaseConfig();
      const config = { ...base, inbox: { ...base.inbox, sources: resolveInboxSources(db, base.inbox.sources) } };
      let next: InboxSourceConfig;
      try {
        next = await editedSource(config, name, row.config, body);
      } catch (error) {
        if (error instanceof InboxSourceError) return refuse(c, error);
        throw error;
      }
      if (inboxSourceNeedsSweep(row.config, next)) {
        const unconfirmed = await confirmExistingFiles(c, config, next, body.confirmFiles);
        if (unconfirmed) return unconfirmed;
      }
      // A first import has no processed_files row yet to lock its account.
      const claude = row.config.parser === "claude";
      if ((claude && collectingClaudeExport(name)) || ((claude || changesDestination(row.config, next))
        && listJobs({ source: name, kind: "inbox-process", status: ["queued", "running"], limit: 1 }, db).length)) {
        return c.json({ error: claude ? "Wait for the Claude import to finish before editing this inbox."
          : "Wait for the import to finish before changing its destination." }, 409);
      }
      const updated = updateInboxSource(db, name, next, body.expectedUpdatedAt);
      if (!updated) return stale();
      notifyInboxConfigChanged();
      return c.json(serializeSource(config, updated.name, updated.config, updated.updatedAt));
    }));
}
