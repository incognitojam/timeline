/** Sorts the files someone chose together into those to read, those with nothing in them, and those that can't be used. */

import { changesReading, combineTables, readTable, sameColumns, type StatementReading, withSettled } from "./read";
import type { StatementLayout } from "./shared/statement";
import { decodeStatement, findTable, StatementError, type StatementTable } from "./table";

export interface StatementFile {
  name: string;
  bytes: Uint8Array;
}

export interface StatementSet {
  /** The files read, in the order `StatementReading` numbers them. */
  used: StatementFile[];
  /** Files with headings and no transactions, from a period without any. */
  empty: string[];
  unusable: { name: string; reason: string }[];
  /** Null when no file has a transaction. */
  reading: StatementReading | null;
}

/** More than anyone's history needs. The shortest rows take about a second a megabyte to read, and the API waits meanwhile. */
export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;

/** ASCII's own character for this. A file that contains it is refused. */
const FILE_SEPARATOR = "\u001c";

/** Files chosen together become the one file the inbox processes, so they import all together or not at all. */
export function joinFiles(files: readonly StatementFile[]): Uint8Array {
  const [only, ...others] = files;
  if (only && others.length === 0) return only.bytes;
  return new TextEncoder().encode(files.map((file) => decodeStatement(file.bytes)).join(FILE_SEPARATOR));
}

export function splitFiles(bytes: Uint8Array): string[] {
  return decodeStatement(bytes).split(FILE_SEPARATOR);
}

type Found = StatementFile & { table: StatementTable };

function tryTable(text: string, columns: readonly string[] | null): StatementTable | string {
  try {
    return findTable(text, columns);
  } catch (error) {
    if (error instanceof StatementError) return error.message;
    throw error;
  }
}

/** The columns most of the files share. The account's saved columns win a tie. */
function commonColumns(found: readonly Found[], saved: StatementLayout | null): StatementTable | null {
  const share = (columns: Pick<StatementTable, "columns" | "header">) => found.filter(({ table }) => sameColumns(columns, table)).length;
  const best = found.reduce<Found | null>((chosen, file) => chosen && share(chosen.table) >= share(file.table) ? chosen : file, null);
  if (!best) return null;
  const usual = saved && found.find(({ table }) => sameColumns(saved, table));
  return usual && share(usual.table) === share(best.table) ? usual.table : best.table;
}

/** Reads with what the account has settled, unless the owner has changed how its rows are read. */
function readKnown(
  table: StatementTable,
  chosen: StatementLayout | null,
  known: StatementLayout | null,
  currency: string | null,
  stored: readonly Record<string, string>[],
): StatementReading {
  if (!chosen || !known) return readTable(table, chosen ?? known, currency);
  return changesReading(known, chosen) ? readTable(table, chosen, currency, stored) : readTable(table, withSettled(chosen, known), currency);
}

/**
 * `chosen` is the layout as the owner has it on screen, `saved` the account's
 * and `earlier` those for other columns it has had. `stored` are its rows as the
 * bank gave them, for when the owner changes how they are read.
 */
export function readFiles(
  files: readonly StatementFile[],
  chosen: StatementLayout | null,
  saved: StatementLayout | null,
  earlier: readonly StatementLayout[] = [],
  stored: readonly Record<string, string>[] = [],
): StatementSet {
  const read = files.map((file) => {
    const text = decodeStatement(file.bytes);
    if (text.includes(FILE_SEPARATOR)) return { ...file, text: "", table: "It has characters no statement uses, so it may be damaged." };
    return { ...file, text, table: text.trim() ? tryTable(text, null) : "There’s nothing in it." };
  });
  const found = read.flatMap(({ table, ...file }) => typeof table === "string" || table.rows.length === 0 ? [] : [{ ...file, table }]);
  const common = commonColumns(chosen ? found.filter(({ table }) => sameColumns(chosen, table)) : found, saved);
  const set: StatementSet = { used: [], empty: [], unusable: [], reading: null };
  const tables: StatementTable[] = [];
  for (const { name, bytes, text, table } of read) {
    // Headings Timeline doesn't know are still recognised when they are the other files' headings.
    const settled = typeof table === "string" && common?.header && text.trim() ? tryTable(text, common.columns) : table;
    if (typeof settled === "string") set.unusable.push({ name, reason: table as string });
    else if (settled.rows.length === 0) set.empty.push(name);
    else if (common && !sameColumns(common, settled)) set.unusable.push({ name, reason: "Its columns are different from the other files’." });
    else {
      set.used.push({ name, bytes });
      tables.push(settled);
    }
  }
  const [first, ...others] = tables;
  if (first) {
    const table = combineTables([first, ...others]);
    const known = [...(saved ? [saved] : []), ...earlier].find((layout) => sameColumns(layout, table)) ?? null;
    set.reading = readKnown(table, chosen, known, saved?.currency ?? null, stored);
  }
  return set;
}
