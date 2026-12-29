#!/usr/bin/env bun
/**
 * Moves the events of the Amex importer to the bank import, in place, so that
 * they keep their event ids and later Amex files match them. Goes away with
 * the Amex importer.
 *
 * Usage, with the service stopped:
 *   bun run src/platforms/amex/scripts/move-to-bank.ts --data <the folder of timeline.db and app-state.db>
 *     --apply   Move them. Without it, only checks and prints what it would do.
 *     --undo    Put everything back as it was, from the file `--apply` saved.
 *
 * Every event is read again from its original row by the bank import's own
 * code and compared with what is stored; if one differs, nothing is written.
 * The originals are saved beside the databases first. Then both databases
 * change in one transaction, so stopped at any point it has done all of it or
 * none, and the same command can run again.
 *
 * Prints counts and event ids only, never anything from an event or a name.
 */

import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { loadEnvFile } from "../../../config";
import type { InboxSourceConfig } from "../../../config/types";
import { APP_STATE_DB_FILE, EMBEDDINGS_DB_FILE } from "../../../db/sibling-files";
import { Database } from "../../../db/sqlite";
import { invalidateStatsCache } from "../../../db/stats";
import { configureBunSqliteForSqliteVec } from "../../../embeddings/sqlite-vec";
import { buildEvent, otherAccount, planImport, STORED_ROWS_SQL, type StoredRow } from "../../bank/plan";
import { readTable, type StatementReading } from "../../bank/read";
import { type ColumnRole, type StatementLayout, uploadName } from "../../bank/shared/statement";
import { formatAmount } from "../../bank/values";
import { amexMeta } from "../meta";

const TIMELINE_DB_FILE = "timeline.db";
export const UNDO_FILE = "amex-before-bank.json";

/** Why it stopped. The message holds nothing from an event. */
class Stop extends Error {}
/** A check that failed, which leaves everything as it was. */
class Refusal extends Stop {
  constructor(why: string) {
    super(`${why}\nNothing was changed. Release the hold, and report this with any event IDs.`);
  }
}

const COLUMNS = ["source", "source_id", "type", "timestamp", "title", "content", "location_name", "tags", "raw_data"] as const;
type Columns = Record<(typeof COLUMNS)[number], string | null>;
type StoredEvent = Columns & { id: number; source_account: string | null };
type Side = "before" | "after";
interface Settings {
  config: string;
  updated_at: string;
}

/** Everything the move changes, before and after. */
interface Move {
  account: string;
  events: ({ id: number } & Record<Side, Columns>)[];
  source: { name: string } & Record<Side, Settings>;
  /** The rows of sync_log about past Amex imports. */
  imports: { id: number; started_at: string }[];
}

const idList = (ids: readonly number[]) => `${ids.length} (event ${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ` and ${ids.length - 20} more` : ""})`;
const columnsOf = (event: Columns) => Object.fromEntries(COLUMNS.map((column) => [column, event[column]])) as Columns;

/** Changes how both databases keep a transaction safe. The service sets "wal" when it opens them. */
const setMode = (db: Database, mode: "wal" | "delete") => ["main", "app"].every((name) => db.query<{ journal_mode: string }, []>(`PRAGMA ${name}.journal_mode = ${mode}`).get()?.journal_mode === mode);

/** Opens both databases, for this process alone: it fails while the service is up, and keeps it from starting halfway. */
function openAlone(folder: string): Database {
  for (const name of [TIMELINE_DB_FILE, APP_STATE_DB_FILE]) {
    if (!existsSync(join(folder, name))) throw new Stop(`There is no ${name} in that folder.`);
    if (lstatSync(join(folder, name)).isSymbolicLink()) throw new Stop(`${name} is a link to a file elsewhere, which could belong to another timeline.`);
  }
  const open = (name: string) => {
    const db = new Database(join(folder, name), { readwrite: true, create: false });
    // A Mac's plain fsync doesn't survive a power cut.
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; PRAGMA fullfsync = ON");
    return db;
  };
  let db: Database | undefined;
  try {
    // Closing it empties its WAL, as for the other two, so that their main files are all there is to copy.
    if (existsSync(join(folder, EMBEDDINGS_DB_FILE))) {
      db = open(EMBEDDINGS_DB_FILE);
      db.exec("BEGIN IMMEDIATE; ROLLBACK");
      db.close(true);
    }
    db = open(TIMELINE_DB_FILE);
    db.run("ATTACH ? AS app", [join(folder, APP_STATE_DB_FILE)]);
    db.exec("BEGIN IMMEDIATE; ROLLBACK");
    // SQLite has recovered from a stopped run by now, but its journals stay until the mode changes.
    if ([TIMELINE_DB_FILE, APP_STATE_DB_FILE].some((name) => existsSync(join(folder, `${name}-journal`)))) {
      setMode(db, "delete");
      setMode(db, "wal");
    }
    return db;
  } catch (error) {
    db?.close();
    const isBusy = error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_BUSY");
    throw new Stop(isBusy ? "Another program has a database open. Stop the service, and any MCP client using it, then try again." : "The databases can't be opened for writing.");
  }
}

// Working out the move

/** How the Amex importer reads an export, as the bank import saves it for an account. */
const ROLES: Partial<Record<ColumnRole, string>> = {
  date: "Date", description: "Description", amount: "Amount", id: "Reference", category: "Category", notes: "Extended Details",
  address: "Address", town: "Town/City", postcode: "Postcode",
};
const layoutOf = (columns: string[]): StatementLayout => ({
  columns, header: true, roles: Object.fromEntries(Object.entries(ROLES).filter(([, column]) => columns.includes(column))),
  dateOrder: "dmy", hasTimes: null, decimal: ".", negativeIs: "in", plusIsIn: null, moneyOutNegative: null, balanceOwed: null, currency: "GBP", statuses: {},
});

function parseRow(event: StoredEvent): Record<string, string> | null {
  try {
    const row: unknown = JSON.parse(event.raw_data ?? "");
    return row && typeof row === "object" && Object.values(row).every((cell) => typeof cell === "string") ? (row as Record<string, string>) : null;
  } catch {
    return null;
  }
}

/** Reads every event again and compares it with what is stored. Returns what each becomes, or throws with the ids that don't convert exactly. */
function convert(stored: readonly StoredEvent[]): { events: Move["events"]; reading: StatementReading } {
  const problems = new Map<string, number[]>();
  const fail = (what: string, id: number) => problems.set(what, [...(problems.get(what) ?? []), id]);
  const refuseIfAny = () => {
    if (problems.size > 0) throw new Refusal(["Some events don't convert exactly:", ...[...problems].map(([what, ids]) => `  ${what}: ${idList(ids)}`)].join("\n"));
  };

  const rows = stored.map(parseRow);
  const columns = Object.keys(rows.find((row) => row !== null) ?? {});
  rows.forEach((row, index) => {
    const id = stored[index]?.id ?? 0;
    if (!row) fail("original row", id);
    else if (JSON.stringify(Object.keys(row)) !== JSON.stringify(columns)) fail("columns unlike the first event's", id);
  });
  refuseIfAny();

  const table = { columns, header: true, linesAbove: 0, linesBelow: 0, rows: rows.map((row, line) => ({ file: 0, line, record: row ?? {}, overflows: false })) };
  const reading = readTable(table, layoutOf(columns));
  if (reading.missing.length > 0 || reading.questions.length > 0) throw new Refusal("The original rows don't have the columns of an Amex export.");
  for (const { line } of reading.rejected) fail("row the bank import can't read", stored[line]?.id ?? 0);
  refuseIfAny();

  const events = reading.settled.map(({ line, record, transaction }) => {
    const event = stored[line] as StoredEvent;
    const built = buildEvent(record, transaction, reading.layout, "UTC");
    const check = (what: string, isSame: boolean) => { if (!isSame) fail(what, event.id); };
    const amount = formatAmount(transaction.amount, "GBP");
    check("ID", transaction.id !== null && transaction.id === event.source_id);
    check("amount, currency or description", [" at ", " refund from ", " - "].some((joint) => event.title === `${amount}${joint}${transaction.description}`) && transaction.currency === "GBP");
    // Events from before the importer gave dates a time have the day alone.
    check("day", event.timestamp === built.timestamp || event.timestamp === transaction.day);
    check("address", event.location_name === built.location_name);
    check("category", event.tags === built.tags);
    check("type", event.type === built.type);
    const searchable = [transaction.description, built.content].flatMap((text) => text.split(" — "));
    check("searchable text", (event.content ?? "").split(" — ").every((part) => part === "" || searchable.includes(part)));
    return { id: event.id, before: columnsOf(event), after: { source: "bank", source_id: `id:${transaction.id}`, ...built } };
  });
  if (events.length !== stored.length) throw new Refusal("Some events were read as more or fewer transactions.");
  refuseIfAny();

  // What the next Amex file would do with them.
  const moved = events.map(({ id, after }) => ({ ...after, id, source_account: "" }) as StoredRow);
  const again = planImport(moved, reading, "UTC");
  if (again.add.length > 0 || again.correct.length > 0 || again.lookalikes > 0) {
    throw new Refusal(`Importing the same rows again would add ${again.add.length} and change ${again.correct.length}.`);
  }
  return { events, reading };
}

const MISMATCH = "The events have moved but the inbox source hasn't, or the other way round, so the two databases don't belong together.";

/** The move for what is stored now, or null when nothing is from Amex. */
function planMove(db: Database): Move | null {
  const stored = db.query<StoredEvent, []>(`SELECT id, source_account, ${COLUMNS.join(", ")} FROM events WHERE source = 'amex' ORDER BY id`).all();
  const sources = db.query<{ name: string } & Settings, []>("SELECT name, config, updated_at FROM app.inbox_sources ORDER BY name").all()
    .map(({ name, ...settings }) => ({ name, settings, config: JSON.parse(settings.config) as InboxSourceConfig }));
  const [source, ...others] = sources.filter(({ config }) => config.parser === "amex");
  const inBank = db.query<StoredRow, []>(STORED_ROWS_SQL).all();
  if (stored.length === 0) {
    if (source && inBank.some((row) => row.source_account === source.config.account)) throw new Refusal(MISMATCH);
    return null;
  }
  if (!source || others.length > 0) throw new Refusal(`This moves one Amex inbox source, but there are ${source ? others.length + 1 : 0}.`);
  const { config } = source;
  const account = config.account ?? "";
  const elsewhere = stored.filter((event) => event.source_account !== account);
  if (elsewhere.length > 0) throw new Refusal(`Some events belong to another account than the inbox source: ${idList(elsewhere.map(({ id }) => id))}`);

  const { events, reading } = convert(stored);
  const accountName = amexMeta.sources[0].label;
  const isTaken = sources.some(({ config: { parser, ...bank } }) => parser === "bank" && (bank.account === account || [bank.account, bank.accountName].some((name) => name?.toLowerCase() === accountName.toLowerCase())));
  if (isTaken || inBank.some((row) => row.source_account === account) || otherAccount(inBank, null, reading.transactions) !== null) {
    throw new Refusal("A bank account already has the name or the transactions this one would get.");
  }

  // No other file in the folder may start to match, only one imported on screen.
  const { patterns } = config;
  const takesUploads = !patterns || patterns.some((pattern) => new Bun.Glob(pattern).match(uploadName("")));
  const after: InboxSourceConfig = { ...config, parser: "bank", accountName, ...(takesUploads ? {} : { patterns: [...patterns, "timeline-upload-*.csv"] }), statement: { layout: reading.layout } };
  return {
    account, events,
    source: { name: source.name, before: source.settings, after: { config: JSON.stringify(after), updated_at: new Date().toISOString() } },
    imports: db.query<Move["imports"][number], []>("SELECT id, started_at FROM app.sync_log WHERE source = 'amex'").all(),
  };
}

// The undo file

const checksum = (move: Move) => new Bun.CryptoHasher("sha256").update(JSON.stringify(move)).digest("hex");

/** What an earlier run saved, or null when there is none. */
function readSaved(path: string): Move | null {
  if (!existsSync(path)) return null;
  try {
    const { sha256, move } = JSON.parse(readFileSync(path, "utf8")) as { sha256: string; move: Move };
    if (sha256 === checksum(move)) return move;
  } catch {}
  throw new Refusal(`${UNDO_FILE} is damaged.`);
}

/** Written whole or not at all, and readable by its owner alone. */
function save(path: string, move: Move): void {
  const unfinished = `${path}.tmp`;
  try {
    // What a stopped run left, or a link, is never written into.
    rmSync(unfinished, { force: true });
    writeFileSync(unfinished, JSON.stringify({ sha256: checksum(move), move }), { mode: 0o600, flag: "wx", flush: true });
    // A full disk can cut it short without an error.
    readSaved(unfinished);
    renameSync(unfinished, path);
    const directory = openSync(dirname(path), "r");
    fsyncSync(directory);
    closeSync(directory);
  } catch {
    rmSync(unfinished, { force: true });
    throw new Refusal("The originals couldn't be saved beside the databases. Is the disk full?");
  }
}

// Making the change, either way

const settingsOf = (db: Database, name: string) => db.query<Settings, [string]>("SELECT config, updated_at FROM app.inbox_sources WHERE name = ?").get(name);
const parserOf = (settings: Settings | null) => settings && (JSON.parse(settings.config) as InboxSourceConfig).parser;

/** An account can be renamed in Sync, which also writes out that the source is on. */
const comparable = (config: string) => ({ enabled: true, ...JSON.parse(config), accountName: null });

/** Refuses unless everything the move changes is as it left it on that side, with no event added since. */
function verify(db: Database, { account, events, source, imports }: Move, side: Side): void {
  const event = db.query<StoredEvent, [number]>(`SELECT id, source_account, ${COLUMNS.join(", ")} FROM events WHERE id = ?`);
  const changed = events.filter(({ id, [side]: expected }) => {
    const now = event.get(id);
    return now?.source_account !== account || COLUMNS.some((column) => now[column] !== expected[column]);
  });
  if (changed.length > 0) throw new Refusal(`Some events have changed since the originals were saved: ${idList(changed.map(({ id }) => id))}`);

  const known = new Set(events.map(({ id }) => id));
  const added = db.query<{ id: number }, [string]>("SELECT id FROM events WHERE source = 'amex' OR (source = 'bank' AND source_account = ?) ORDER BY id").all(account).filter(({ id }) => !known.has(id));
  if (added.length > 0) throw new Refusal(`Events were imported since the originals were saved: ${idList(added.map(({ id }) => id))}`);

  const now = settingsOf(db, source.name);
  if (!now || !Bun.deepEquals(comparable(now.config), comparable(source[side].config))) throw new Refusal("The inbox source has been removed, or has other settings since the originals were saved.");

  const record = db.query<{ source: string; started_at: string }, [number]>("SELECT source, started_at FROM app.sync_log WHERE id = ?");
  const isSame = imports.every(({ id, started_at }) => Bun.deepEquals(record.get(id), { source: side === "after" ? "bank" : "amex", started_at }));
  if (!isSame) throw new Refusal("The records of past imports have changed since the originals were saved.");
}

/** Changes both databases, or neither. */
function change(db: Database, folder: string, move: Move, to: Side): void {
  try {
    // WAL commits each database on its own; with rollback journals, one commit covers both.
    const isSet = setMode(db, "delete");
    // Some SQLite libraries keep a full WAL, and go on using it whatever the mode.
    const hasWal = [TIMELINE_DB_FILE, APP_STATE_DB_FILE].some((name) => (statSync(join(folder, `${name}-wal`), { throwIfNoEntry: false })?.size ?? 0) > 0);
    if (!isSet || hasWal) throw new Refusal("This SQLite library can't change both databases together.");
    db.transaction(() => {
      const update = db.query(`UPDATE events SET ${COLUMNS.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`);
      for (const event of move.events) update.run(...COLUMNS.map((column) => event[to][column]), event.id);
      invalidateStatsCache(db);
      const { config, updated_at } = move.source[to];
      db.run("UPDATE app.inbox_sources SET config = ?, updated_at = ? WHERE name = ?", [config, updated_at, move.source.name]);
      for (const { id } of move.imports) db.run("UPDATE app.sync_log SET source = ? WHERE id = ?", [to === "after" ? "bank" : "amex", id]);
      verify(db, move, to);
    }).immediate();
  } finally {
    setMode(db, "wal");
  }
}

export type Mode = "check" | "apply" | "undo";

function run(db: Database, folder: string, mode: Mode): string[] {
  const undoFile = join(folder, UNDO_FILE);
  const saved = readSaved(undoFile);
  const source = db.query<{ source: string }, [number]>("SELECT source FROM events WHERE id = ?");
  // The originals outlast a run stopped before it moved the events, or after it put them back.
  const isMoved = saved !== null && !saved.events.every(({ id }) => source.get(id)?.source === "amex");

  if (mode === "undo") {
    if (!saved) throw new Refusal(`There is no ${UNDO_FILE} in that folder, so there is nothing to undo.`);
    if (isMoved) {
      verify(db, saved, "after");
      change(db, folder, saved, "before");
    } else if (parserOf(settingsOf(db, saved.source.name)) !== "amex") {
      throw new Refusal(MISMATCH);
    }
    rmSync(undoFile);
    return [`Events: ${saved.events.length}. ${isMoved ? "Undone" : "They were already as before"}, and ${UNDO_FILE} is removed.`];
  }

  const move = planMove(db);
  if (!move) return ["Nothing to move: there are no Amex events."];
  if (isMoved) throw new Refusal(`${UNDO_FILE} still holds the originals of an earlier move.`);
  const timed = move.events.filter(({ before, after }) => before.timestamp !== after.timestamp).length;
  const lines = [
    `Events: ${move.events.length}. Inbox sources: 1. Records of past imports: ${move.imports.length}.`,
    "Every event keeps its ID, amount, currency, description, day, address, category, type and every searchable word.",
    ...(timed > 0 ? [`Dates that had no time and get midnight: ${timed}.`] : []),
    "Importing the same rows again would add 0 and change 0.",
  ];
  if (mode === "check") return [...lines, "Dry run: nothing was changed. Add --apply to move them."];
  save(undoFile, move);
  change(db, folder, move, "after");
  return [...lines, `Moved. The originals are in ${UNDO_FILE} beside the databases.`];
}

/** Returns what to print. */
export function moveToBank(folder: string, mode: Mode): string[] {
  const db = openAlone(folder);
  try {
    return run(db, folder, mode);
  } finally {
    db.close(true);
  }
}

function options(): { data?: string; apply?: boolean; undo?: boolean } {
  try {
    return parseArgs({ options: { data: { type: "string" }, apply: { type: "boolean" }, undo: { type: "boolean" } } }).values;
  } catch {
    throw new Stop("Use --data <folder>, then --apply or --undo.");
  }
}

/** The SQLite library the service uses, chosen before a database opens. */
function useServiceSqlite(): void {
  try {
    loadEnvFile();
    configureBunSqliteForSqliteVec();
  } catch {
    throw new Stop("Timeline's env file, or the SQLite library it names, can't be loaded.");
  }
}

if (import.meta.main) {
  try {
    const { data, apply, undo } = options();
    if (!data) throw new Stop("Give the folder of the databases with --data. It is never guessed.");
    if (apply && undo) throw new Stop("Choose --apply or --undo.");
    useServiceSqlite();
    for (const line of moveToBank(data, undo ? "undo" : apply ? "apply" : "check")) console.log(line);
  } catch (error) {
    // Another error's message could quote an event.
    console.error(error instanceof Stop ? error.message : `Stopped by an unexpected ${error instanceof Error ? error.name : "error"}. Either everything was changed or nothing was. Keep the hold, and run the same command again.`);
    process.exit(1);
  }
}
