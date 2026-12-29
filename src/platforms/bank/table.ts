/** Finds the table of transactions in a statement file: its delimiter, header and rows. */

import { type DelimitedRow, parseDelimited } from "../../lib/csv";
import { COLUMN_ROLES, type ColumnRole } from "./shared/statement";
import { cutAmount, dateOrders, looksLikeAmount } from "./values";

/** A file that can't be read at all. The message never quotes the file. */
export class StatementError extends Error {}

export interface StatementRow {
  /** Which of the files read together the row is in, from 0. */
  file: number;
  line: number;
  /** The original cells by column name. */
  record: Record<string, string>;
  /** The row has more values than the table has columns. */
  overflows: boolean;
}

export interface StatementTable {
  columns: string[];
  header: boolean;
  /** None in a file for a period without transactions, which has only headings. */
  rows: StatementRow[];
  /** Lines above the header, or above the first transaction when there is none. */
  linesAbove: number;
  /** Closing lines that aren't shaped like transactions, such as an account's limit. */
  linesBelow: number;
}

const DELIMITERS = [",", ";", "\t"];

/** Ordinary words for each kind of column, most specific first. */
const HEADER_WORDS: Record<ColumnRole, readonly string[]> = {
  date: ["transaction date", "date", "date of transaction", "posting date", "posted date", "date posted", "booking date", "completed date", "date completed", "created date", "date created", "date and time", "date time", "timestamp", "value date"],
  time: ["time", "transaction time"],
  moneyOut: ["money out", "paid out", "debit", "debits", "debit amount", "amount out", "out", "withdrawal", "withdrawals", "outgoing"],
  moneyIn: ["money in", "paid in", "credit", "credits", "credit amount", "amount in", "in", "deposit", "deposits", "incoming"],
  amount: ["amount", "transaction amount", "net amount", "value", "total", "debit credit"],
  balance: ["balance", "running balance", "account balance", "closing balance", "balance after", "available balance"],
  currency: ["currency", "currency code", "account currency", "ccy"],
  id: ["transaction id", "id", "transaction identifier", "unique id", "transaction number", "transaction reference", "reference number"],
  description: ["description", "transaction description", "details", "transaction details", "narrative", "particulars", "memo", "text", "merchant description"],
  party: ["name", "counterparty", "counterparty name", "payee", "payee name", "beneficiary", "merchant", "merchant name", "recipient", "other party"],
  category: ["category", "transaction category", "spending category"],
  notes: ["notes", "note", "reference", "payment reference", "memo", "comment", "comments", "message"],
  status: ["status", "transaction status", "state"],
  address: ["address", "merchant address", "street", "street address"],
  town: ["town city", "town", "city", "merchant city", "location"],
  postcode: ["postcode", "post code", "postal code", "zip", "zip code", "merchant postcode"],
};

export const PLACE_ROLES = ["address", "town", "postcode"] as const satisfies readonly ColumnRole[];
/** What shows that a row is the headings. An address above the table can be the account holder's, under headings of its own. */
const TELLING_ROLES = COLUMN_ROLES.filter((role) => !PLACE_ROLES.some((place) => place === role));

export function headerWords(role: ColumnRole): readonly string[] {
  return HEADER_WORDS[role];
}

/** Longer than any heading worth recognising. Every stored row repeats them, so longer ones are cut. */
const LONGEST_HEADING = 100;
const MOST_COLUMNS = 100;

/** A header without case, punctuation or a bracketed currency. */
export function plainHeader(name: string): string {
  return name.slice(0, LONGEST_HEADING).replace(/\(.*?\)/g, " ").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function decodeStatement(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Older spreadsheets write £ and € as single bytes. Any character read whole means UTF-8 with damage instead, since those hardly ever form one.
    const lenient = new TextDecoder("utf-8").decode(bytes);
    return /[^\0-\x7f\ufffd]/.test(lenient) ? lenient : new TextDecoder("windows-1252").decode(bytes);
  }
}

const isDate = (cell: string) => dateOrders(cell) !== null;

function looksLikeTransaction(cells: readonly string[]): boolean {
  const dates = cells.filter(isDate).length;
  return dates > 0 && cells.some((cell) => !isDate(cell) && looksLikeAmount(cell));
}

function headerRoles(cells: readonly string[]): number {
  if (cells.some((cell) => isDate(cell) || looksLikeAmount(cell))) return 0;
  const names = new Set(cells.map(plainHeader));
  return TELLING_ROLES.filter((role) => HEADER_WORDS[role].some((word) => names.has(word))).length;
}

/** The header's index, or -1. The columns looked for or a row of known names win; otherwise text directly above the first transaction. */
function findHeader(rows: readonly DelimitedRow[], firstTransaction: number, columns: readonly string[] | null): number {
  const searched = rows.slice(0, Math.max(firstTransaction, 50));
  if (columns) {
    const exact = searched.findIndex((row) => uniqueNames(row.cells, columns.length).every((name, index) => name === columns[index]));
    if (exact !== -1) return exact;
  }
  const known = searched.findIndex((row) => headerRoles(row.cells) >= 2);
  if (known !== -1) return known;
  const above = rows[firstTransaction - 1];
  const width = rows[firstTransaction]?.cells.length ?? 0;
  if (!above || above.cells.length < width) return -1;
  const filled = above.cells.filter((cell) => cell.trim());
  const textOnly = filled.every((cell) => !isDate(cell) && !looksLikeAmount(cell));
  return textOnly && filled.length > width / 2 ? firstTransaction - 1 : -1;
}

function uniqueNames(cells: readonly string[], width: number): string[] {
  const names = new Set<string>();
  for (let index = 0; index < width; index++) {
    const base = cells[index]?.slice(0, LONGEST_HEADING).replace(/\s+/g, " ").trim() || `Column ${index + 1}`;
    let name = base;
    for (let copy = 2; names.has(name); copy++) name = `${base} (${copy})`;
    names.add(name);
  }
  return [...names];
}

function lastFilled(cells: readonly string[]): number {
  let length = cells.length;
  while (length > 0 && !cells[length - 1]?.trim()) length--;
  return length;
}

/**
 * How many rows close the file without being transactions: those after a blank
 * line that open with a label, hold no date where the table does, and stop
 * short of the columns every transaction fills. An unreadable transaction still
 * fills its row, so it stays in and is reported.
 */
function closingLines(rows: readonly DelimitedRow[], header: DelimitedRow | undefined): number {
  let start = rows.length - 1;
  while (start > 0 && !rows[start]?.afterBlank) start--;
  if (start <= 0) return 0;
  const table = rows.slice(0, start).filter((row) => looksLikeTransaction(row.cells));
  const shape = table.length > 0 ? table : header && rows.indexOf(header) < start ? [header] : [];
  if (shape.length === 0) return 0;
  const width = shape.reduce((least, row) => Math.min(least, lastFilled(row.cells)), Number.POSITIVE_INFINITY);
  const dateWords = HEADER_WORDS.date;
  const dateColumns = new Set(shape.flatMap((row) => row.cells.flatMap((cell, index) => isDate(cell) || (row === header && dateWords.includes(plainHeader(cell))) ? [index] : [])));
  const closes = ({ cells }: DelimitedRow) =>
    /^\s*\p{L}\D*$/u.test(cells[0] ?? "") && lastFilled(cells) < width && ![...dateColumns].some((index) => isDate(cells[index] ?? ""));
  return rows.slice(start).every(closes) ? rows.length - start : 0;
}

const NUMBER_ROLES: readonly ColumnRole[] = ["amount", "moneyIn", "moneyOut", "balance"];

/** Whether a column is meant for text: its heading says so, or, for a heading Timeline doesn't know, some row has text there. */
function holdsText(name: string, index: number, rows: readonly DelimitedRow[]): boolean {
  const role = COLUMN_ROLES.find((candidate) => HEADER_WORDS[candidate].includes(plainHeader(name)));
  if (role) return !NUMBER_ROLES.includes(role);
  return rows.some(({ cells }) => cells[index]?.trim() && !looksLikeAmount(cells[index]));
}

const mayBeCut = (cells: readonly string[]) => cells.some((cell, index) => cutAmount(cell, cells[index + 1] ?? "") !== null);

/**
 * Whether the comma in an unquoted 3,200.00 has cut it in two: a short whole
 * number, then three more digits in a column `forText`. Digits alone could be a
 * reference, so without decimals the row must also be `wider` than the headings.
 */
function cutsAmount(cells: readonly string[], forText: (index: number) => boolean, wider: boolean): boolean {
  return cells.some((cell, index) => {
    const cut = forText(index + 1) ? cutAmount(cell, cells[index + 1] ?? "") : null;
    return cut === "decimals" || (cut === "digits" && wider);
  });
}

interface Candidate {
  delimiter: string;
  rows: DelimitedRow[];
  unclosedQuoteLine: number | null;
  found: number;
  linesBelow: number;
}

function readAs(text: string, delimiter: string, columns: readonly string[] | null): Candidate {
  const parsed = parseDelimited(text, delimiter);
  const headerIndex = findHeader(parsed.rows, parsed.rows.findIndex((row) => looksLikeTransaction(row.cells)), columns);
  const linesBelow = closingLines(parsed.rows, parsed.rows[headerIndex]);
  const rows = parsed.rows.slice(0, parsed.rows.length - linesBelow);
  return { delimiter, rows, linesBelow, unclosedQuoteLine: parsed.unclosedQuoteLine, found: rows.filter((row) => looksLikeTransaction(row.cells)).length };
}

/** The table's rows, from the delimiter that yields the most transactions. `columns` are ones to look for by exact name. */
export function findTable(text: string, columns: readonly string[] | null = null): StatementTable {
  const plain = text.replace(/^\ufeff/, "");
  const candidates = DELIMITERS.map((delimiter) => readAs(plain, delimiter, columns));
  const most = Math.max(...candidates.map((candidate) => candidate.found));
  const best = candidates.find((candidate) => candidate.found === most && (most > 0 || findHeader(candidate.rows, -1, columns) === candidate.rows.length - 1));
  if (!best || best.rows.length === 0) throw new StatementError("No transactions found. Choose a CSV with a date and an amount on each row.");
  if (best.unclosedQuoteLine !== null) {
    throw new StatementError(`The file ends inside a quoted value that starts on line ${best.unclosedQuoteLine}. It may be cut short, so download it again.`);
  }

  const firstTransaction = best.rows.findIndex((row) => looksLikeTransaction(row.cells));
  const headerIndex = findHeader(best.rows, firstTransaction, columns);
  const header = best.rows[headerIndex];
  const rows = best.rows.slice(headerIndex === -1 ? firstTransaction : headerIndex + 1);
  const top = header ?? best.rows[firstTransaction];
  const commas = best.delimiter === "," && header !== undefined;
  const usual = (from: readonly DelimitedRow[]) => {
    const widths = from.filter((row) => looksLikeTransaction(row.cells)).map((row) => row.cells.length).sort((a, b) => a - b);
    return widths[Math.floor(widths.length / 2)] ?? 0;
  };
  // Rows that may hold a cut amount can't show how wide a row should be.
  const usualWidth = usual(commas ? rows.filter((row) => !mayBeCut(row.cells)) : rows);
  const width = header ? lastFilled(header.cells) : usualWidth;
  if (width > MOST_COLUMNS) throw new StatementError("This file has too many columns to be a statement.");
  const names = uniqueNames(header?.cells ?? [], width);
  const headerWidth = header?.cells.length ?? usualWidth;
  const textColumns = names.map((name, index) => commas && holdsText(name, index, rows));
  // A stray delimiter pushes a row past the last heading. When the row ends in empty cells only their number shows it,
  // and some banks end every row with one more than the headings have.
  const overflows = ({ cells }: DelimitedRow) =>
    lastFilled(cells) > names.length || cells.length > Math.max(headerWidth, usualWidth) ||
    cutsAmount(cells, (index) => textColumns[index] ?? false, cells.length > headerWidth);
  return {
    columns: names,
    header: header !== undefined,
    linesAbove: top ? top.line - 1 : 0,
    linesBelow: best.linesBelow,
    rows: rows.map((row) => ({
      file: 0,
      line: row.line,
      record: Object.fromEntries(names.map((name, index) => [name, row.cells[index] ?? ""])),
      overflows: overflows(row),
    })),
  };
}
