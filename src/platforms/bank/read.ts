/** Turns a statement file into transactions, working out its columns or asking when it can't be sure. */

import { type BalanceRow, balanceDirection, checkBalance, findGaps } from "./balance";
import { countLookalikes, matchTransactions, type Stored } from "./match";
import {
  COLUMN_ROLES, type ColumnRole, type RowStatus, type StatementLayout, type StatementPreview, type StatementQuestion,
} from "./shared/statement";
import { decodeStatement, findTable, headerWords, plainHeader, PLACE_ROLES, StatementError, type StatementRow, type StatementTable } from "./table";
import {
  amountSign, currencyIn, dateOrders, decimalPlaces, detectDecimal, formatBalance, HIDDEN_DESCRIPTION, isCurrency, isHidden, likelyCurrency, looksLikeAmount,
  MIDNIGHT, NO_DESCRIPTION, parseStatementAmount, parseStatementDate, type StatementDate, writtenTime,
} from "./values";

export interface StatementTransaction extends StatementDate {
  description: string;
  party: string | null;
  /** Ten-thousandths; money out is negative. */
  amount: number;
  currency: string;
  balance: number | null;
  id: string | null;
  category: string | null;
  notes: string | null;
  /** The merchant's address. */
  place: string | null;
}

export type RowReading =
  | { kind: "done"; transaction: StatementTransaction }
  /** What could be read of a row that isn't imported either way; an unfinished one often has no date yet. */
  | { kind: "pending" | "declined"; transaction: StatementTransaction | null }
  | { kind: "rejected"; reason: string };

export interface ReadRow {
  file: number;
  line: number;
  record: Record<string, string>;
  transaction: StatementTransaction;
}

/** One or more files with the same columns, read together. */
export interface StatementReading {
  table: StatementTable;
  layout: StatementLayout;
  missing: StatementPreview["missing"];
  questions: StatementQuestion[];
  currencyInFile: boolean;
  datesNeedOrder: boolean;
  /** Each transaction once, however many of the files hold it. */
  transactions: ReadRow[];
  /** Every finished transaction, before repeats are left out. */
  settled: ReadRow[];
  /** Rows left out because an earlier file already had them. */
  repeated: number;
  /** Rows that may repeat an earlier file's, by `countLookalikes`. */
  lookalikes: number;
  pending: number;
  declined: number;
  rejected: { file: number; line: number; reason: string }[];
  balance: { status: "none" | "ok" } | { status: "wrong"; checked: number; breaks: number; first: { file: number; line: number; day: string; expected: string; found: string } };
  /** Periods the balances show no file covers. */
  gaps: { after: string; before: string }[];
}

const tidy = (value: string) => value.replace(/^="(.*)"$/, "$1").replace(/\s+/g, " ").trim();

const STATUS_WORDS: [RowStatus, RegExp][] = [
  ["pending", /^(pending|processing|authori[sz]ed|uncleared|unsettled|in progress|scheduled|upcoming)$/],
  ["declined", /^(declined|rejected|failed|cancell?ed|void|voided|blocked)$/],
  ["done", /^(completed?|settled|posted|cleared|booked|successful|success|processed|executed|done|paid)$/],
];

function statusOf(raw: string, layout: StatementLayout): RowStatus | null {
  const text = tidy(raw).toLowerCase();
  if (!text) return "done";
  // The file's own word, which could be one that every object has.
  const known = Object.hasOwn(layout.statuses, text) ? layout.statuses[text] : undefined;
  return known ?? STATUS_WORDS.find(([, words]) => words.test(text))?.[0] ?? null;
}

function cell(record: Record<string, string>, layout: StatementLayout, role: ColumnRole): string {
  const column = layout.roles[role];
  return column === undefined ? "" : tidy(record[column] ?? "");
}

/** The signed amount, or why there isn't one. Only call with a decided layout. */
function readAmount(record: Record<string, string>, layout: StatementLayout): number | string {
  const decimal = layout.decimal ?? ".";
  if (layout.roles.amount !== undefined) {
    const text = cell(record, layout, "amount");
    if (!text) return "No amount";
    const amount = parseStatementAmount(text, decimal);
    if (!amount) return "Amount can't be read";
    const fixed = amount.marked || (layout.plusIsIn && amountSign(text) === "+");
    return layout.negativeIs === "in" && !fixed ? 0 - amount.units : amount.units;
  }
  const texts = [cell(record, layout, "moneyIn"), cell(record, layout, "moneyOut")];
  if (texts.every((text) => !text)) return "No amount";
  const [paidIn, paidOut] = texts.map((text) => text ? parseStatementAmount(text, decimal)?.units ?? null : 0);
  if (paidIn == null || paidOut == null) return "Amount can't be read";
  if (paidIn !== 0 && paidOut !== 0) return "Both money in and money out";
  return paidIn + (layout.moneyOutNegative ? paidOut : 0 - paidOut);
}

/** Reads one row. The result depends only on the row and the layout, so stored rows can be read again. */
export function readRow(record: Record<string, string>, layout: StatementLayout): RowReading {
  const status = statusOf(cell(record, layout, "status"), layout);
  if (!status) return { kind: "rejected", reason: "Status isn't known" };
  const read = readTransaction(record, layout);
  if (status === "done") return read;
  return { kind: status, transaction: read.kind === "done" ? read.transaction : null };
}

/** Quotes round a value, which some exports add so that a spreadsheet keeps it as text. */
export const unquoted = (text: string) => text.replace(/^['"`\u2018-\u201d]+|['"`\u2018-\u201d]+$/g, "").trim();

/** The bank's own ID. A short number only counts the rows, and starts again in every file, unless it is written with quotes. */
function readId(record: Record<string, string>, layout: StatementLayout): string | null {
  const text = cell(record, layout, "id");
  return /^\d{1,6}$/.test(text) ? null : unquoted(text) || null;
}

function readTransaction(record: Record<string, string>, layout: StatementLayout): Extract<RowReading, { kind: "done" | "rejected" }> {
  const dateText = cell(record, layout, "date");
  if (!dateText) return { kind: "rejected", reason: "No date" };
  const date = parseStatementDate(dateText, layout.dateOrder, cell(record, layout, "time"));
  if (!date) return { kind: "rejected", reason: "Date can't be read" };
  if (date.time === MIDNIGHT && !layout.hasTimes) Object.assign(date, { time: null, offset: null });
  const amount = readAmount(record, layout);
  if (typeof amount === "string") return { kind: "rejected", reason: amount };
  const currencyText = cell(record, layout, "currency");
  const code = currencyText.toUpperCase();
  const currency = layout.roles.currency === undefined ? layout.currency : isCurrency(code) ? code : currencyIn(currencyText);
  if (!currency) return { kind: "rejected", reason: currencyText ? "Currency can't be read" : "No currency" };
  const written = (["amount", "moneyIn", "moneyOut"] as const).map((role) => currencyIn(cell(record, layout, role))).find((code) => code !== null);
  if (written && written !== currency) return { kind: "rejected", reason: "Amount is in another currency" };
  const optional = (role: ColumnRole) => cell(record, layout, role) || null;
  const described = [optional("description"), optional("party")];
  const [description, party] = described.map((text) => text && isHidden(text) ? null : text);
  return {
    kind: "done",
    transaction: {
      ...date,
      description: description ?? party ?? (described.some((text) => text !== null) ? HIDDEN_DESCRIPTION : NO_DESCRIPTION),
      party: party ?? null,
      amount,
      currency,
      balance: parseStatementAmount(cell(record, layout, "balance"), layout.decimal ?? ".")?.units ?? null,
      id: readId(record, layout),
      category: optional("category"),
      notes: optional("notes"),
      place: PLACE_ROLES.map((role) => cell(record, layout, role)).filter(Boolean).join(", ") || null,
    },
  };
}

// Working out the columns

const columnValues = new WeakMap<StatementTable, Map<string, string[]>>();

/** A column's values, leaving out rows whose stray delimiter shifts their cells along. Every decision reads them, so they are kept. */
function values(table: StatementTable, column: string): string[] {
  const known = columnValues.get(table) ?? new Map<string, string[]>();
  columnValues.set(table, known);
  let items = known.get(column);
  if (!items) {
    items = table.rows.filter((row) => !row.overflows).map((row) => tidy(row.record[column] ?? "")).filter(Boolean);
    known.set(column, items);
  }
  return items;
}

function share(items: readonly string[], test: (value: string) => boolean): number {
  return items.length === 0 ? 0 : items.filter(test).length / items.length;
}

const isDate = (value: string) => dateOrders(value) !== null;

function byFile<T>(items: readonly T[], file: (item: T) => number): T[][] {
  const files: T[][] = [];
  for (const item of items) (files[file(item)] ??= []).push(item);
  return files.filter((rows) => rows !== undefined);
}

/** Account numbers and references are digits too, but amounts have a sign, a symbol or a decimal part. */
function isAmountColumn(items: readonly string[]): boolean {
  return share(items, looksLikeAmount) >= 0.8 && !items.every((value) => /^\d{5,}$|^0\d+$/.test(value)) && share(items, isDate) < 0.5;
}

/** Whether every row has a value and none repeats within its own file; files that overlap repeat each other's. */
function isUnique(table: StatementTable, column: string): boolean {
  const seen = new Set<string>();
  return table.rows.every(({ file, record, overflows }) => {
    const value = tidy(record[column] ?? "");
    const key = `${file} ${value}`;
    if (overflows) return true;
    if (!value || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Whether a "Reference" column holds the bank's own IDs rather than what was typed with a payment: codes of one length, each used once. */
function holdsIds(table: StatementTable, column: string): boolean {
  const items = values(table, column).map(unquoted);
  const length = items[0]?.length;
  return items.length >= 3 && isUnique(table, column) && items.every((value) => value.length === length && /^(?=.*\d)[\w-]{8,}$/.test(value));
}

const MORE_NOTES = ["extended details", "additional details", "additional information"];

/** A column with more kinds of value than this isn't a status. */
const MOST_STATUSES = 12;

/** Columns worth keeping by name when a file has nothing in them. The columns are worked out once, and a later file may fill them. */
const MAY_BE_EMPTY: readonly ColumnRole[] = ["time", "moneyOut", "moneyIn", "balance", "category", "notes", "status", ...PLACE_ROLES];

function suits(role: ColumnRole, table: StatementTable, column: string): boolean {
  const items = values(table, column);
  switch (role) {
    case "date": return share(items, isDate) >= 0.5;
    case "time": return share(items, (value) => /^\d{1,2}:\d{2}/.test(value)) >= 0.5;
    case "amount": case "moneyIn": case "moneyOut": return items.length > 0 && share(items, looksLikeAmount) >= 0.5;
    case "balance": return share(items, looksLikeAmount) >= 0.5 && (new Set(items).size > 1 || items.length < 3);
    case "currency": return share(items, (value) => isCurrency(value.toUpperCase()) || currencyIn(value) !== null) >= 0.5;
    case "id": return isUnique(table, column);
    case "status": return items.length > 0 && new Set(items).size <= MOST_STATUSES;
    default: return items.length > 0;
  }
}

function emptyLayout(table: StatementTable): StatementLayout {
  return {
    columns: table.columns, header: table.header, roles: {}, dateOrder: null, hasTimes: null, decimal: null, negativeIs: null,
    plusIsIn: null, moneyOutNegative: null, balanceOwed: null, currency: null, statuses: {},
  };
}

function decideDecimal(table: StatementTable, roles: StatementLayout["roles"], currency: string | null): "." | "," | null {
  const columns = [roles.amount, roles.moneyIn, roles.moneyOut, roles.balance].filter((name) => name !== undefined);
  const amounts = columns.flatMap((name) => values(table, name));
  const listed = roles.currency === undefined ? undefined : values(table, roles.currency)[0]?.toUpperCase();
  const code = listed && isCurrency(listed) ? listed : currency ?? firstCurrency([...columns, ...amounts.slice(0, 20)], currencyIn);
  return detectDecimal(amounts, code ? decimalPlaces(code) : undefined);
}

/** Each file's rows as the balance check needs them, with one column's amounts or two columns' difference. */
function movements(table: StatementTable, { roles, decimal: decided }: Pick<StatementLayout, "roles" | "decimal">): (BalanceRow & { row: StatementRow })[][] {
  const decimal = decided ?? decideDecimal(table, roles, null) ?? ".";
  const read = (row: StatementRow, column: string | undefined) =>
    column === undefined ? null : parseStatementAmount(tidy(row.record[column] ?? ""), decimal)?.units ?? null;
  const rows = table.rows.filter((row) => !row.overflows).flatMap((row) => {
    const amount = roles.amount !== undefined ? read(row, roles.amount) : [roles.moneyIn, roles.moneyOut].some((name) => read(row, name) !== null)
      ? (read(row, roles.moneyIn) ?? 0) - (read(row, roles.moneyOut) ?? 0) : null;
    return amount === null ? [] : [{ row, amount, balance: read(row, roles.balance), currency: "" }];
  });
  return byFile(rows, ({ row }) => row.file);
}

const MOST_NUMBER_COLUMNS = 8;

/** Finds the amounts among unnamed number columns: the ones the balance follows, or the only one there is. */
function amountsByContent(table: StatementTable, columns: readonly string[]): StatementLayout["roles"] {
  // Every pair and trio is tried, so a file of nothing but numbers isn't.
  const numbers = columns.filter((name) => isAmountColumn(values(table, name))).slice(0, MOST_NUMBER_COLUMNS);
  const follows = (roles: StatementLayout["roles"], direction?: "+") => {
    const found = balanceDirection(movements(table, { roles, decimal: null }));
    return found !== null && (direction === undefined || found === direction);
  };
  for (const balance of numbers) {
    if (values(table, balance).length < table.rows.length / 2) continue;
    const others = numbers.filter((name) => name !== balance);
    for (const amount of others) {
      if (values(table, amount).length > table.rows.length * 0.8 && follows({ amount, balance })) return { amount, balance };
    }
    for (const moneyIn of others) {
      for (const moneyOut of others) {
        if (moneyIn !== moneyOut && follows({ moneyIn, moneyOut, balance }, "+")) return { moneyIn, moneyOut, balance };
      }
    }
  }
  return numbers.length === 1 ? { amount: numbers[0] } : {};
}

function guessRoles(table: StatementTable): StatementLayout["roles"] {
  const roles: StatementLayout["roles"] = {};
  const wholeRows = table.rows.filter((row) => !row.overflows).length;
  const free = () => table.columns.filter((name) => !Object.values(roles).includes(name));
  const byName = (role: ColumnRole) => {
    const named = headerWords(role).flatMap((word) => free().filter((name) => plainHeader(name) === word));
    return named.find((name) => suits(role, table, name)) ??
      (MAY_BE_EMPTY.includes(role) ? named.find((name) => values(table, name).length === 0) : undefined);
  };
  const assign = (role: ColumnRole, column: string | undefined) => {
    if (column !== undefined) roles[role] = column;
  };
  if (table.header) {
    for (const role of ["date", "time", "moneyOut", "moneyIn"] as const) assign(role, byName(role));
    const money = [roles.moneyIn, roles.moneyOut];
    if (money.includes(undefined) || money.every((name) => name !== undefined && values(table, name).length === 0)) {
      delete roles.moneyIn;
      delete roles.moneyOut;
      assign("amount", byName("amount"));
    }
    for (const role of ["balance", "currency", "id"] as const) assign(role, byName(role));
    if (roles.id === undefined) assign("id", free().find((name) => plainHeader(name) === "reference" && holdsIds(table, name)));
    for (const role of ["description", "party", "category", "notes", "status"] as const) assign(role, byName(role));
    // Unless something else is named as the description, one of these can be all the file says about a transaction.
    if (roles.description !== undefined || roles.party !== undefined) {
      for (const role of PLACE_ROLES) assign(role, byName(role));
      if (roles.notes === undefined) assign("notes", free().find((name) => MORE_NOTES.includes(plainHeader(name))));
    }
  }
  if (roles.date === undefined) assign("date", free().find((name) => share(values(table, name), isDate) >= 0.8));
  if (roles.currency === undefined) {
    assign("currency", free().find((name) => values(table, name).length === wholeRows && share(values(table, name), isCurrency) === 1));
  }
  if (roles.amount === undefined && roles.moneyIn === undefined) {
    delete roles.balance;
    Object.assign(roles, amountsByContent(table, free()));
  }
  if (roles.description === undefined && roles.party === undefined) {
    const weight = (name: string) => {
      const items = values(table, name);
      return new Set(items).size * share(items, (value) => /\p{L}{2}/u.test(value)) * (items.join("").length / Math.max(1, items.length));
    };
    const best = free().filter((name) => !isAmountColumn(values(table, name)) && share(values(table, name), isDate) < 0.5)
      .sort((a, b) => weight(b) - weight(a))[0];
    if (best !== undefined && weight(best) > 0) assign("description", best);
  }
  return roles;
}

// Decisions the columns alone don't settle

const longDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
export const formatDay = (day: string) => longDay.format(new Date(`${day}T00:00:00Z`));

function range(days: string[]): string {
  const sorted = days.sort();
  const [from, to] = [sorted[0], sorted.at(-1)];
  if (!from || !to) return "";
  return from === to ? formatDay(from) : `${formatDay(from)} to ${formatDay(to)}`;
}

function decideDates(table: StatementTable, layout: StatementLayout, questions: StatementQuestion[]): boolean {
  const column = layout.roles.date;
  if (column === undefined) return false;
  const dates = values(table, column);
  const orders = dates.map(dateOrders).filter((order) => order !== null && order !== "any");
  if (orders.length === 0 || layout.dateOrder) return orders.length > 0;
  const dmy = orders.filter((order) => order.dmy).length;
  const mdy = orders.filter((order) => order.mdy).length;
  if (dmy !== mdy) {
    layout.dateOrder = dmy > mdy ? "dmy" : "mdy";
    return true;
  }
  const option = (label: string, dateOrder: "dmy" | "mdy") => ({
    label,
    detail: range(dates.flatMap((date) => parseStatementDate(date, dateOrder)?.day ?? [])),
    layout: { ...layout, dateOrder },
  });
  questions.push({
    id: "date-order",
    text: `Dates like ${dates.find((date) => dateOrders(date) !== "any")} can be read two ways. Which dates ${new Set(table.rows.map((row) => row.file)).size > 1 ? "do these statements" : "does this statement"} cover?`,
    options: [option("Day first", "dmy"), option("Month first", "mdy")],
  });
  return true;
}

/** Stays undecided when every time is midnight, so a later file can still settle it. */
function decideTimes(table: StatementTable, layout: StatementLayout): void {
  const { date, time } = layout.roles;
  if (layout.hasTimes || date === undefined) return;
  const times = table.rows.map(({ record }) => writtenTime(tidy(record[date] ?? ""), time === undefined ? "" : tidy(record[time] ?? "")));
  // A bank that pads its dates fills every row, so a time column with gaps gives real times.
  const gaps = time !== undefined && values(table, time).length > 0 && table.rows.some(({ record, overflows }) => !overflows && !tidy(record[time] ?? "") && isDate(tidy(record[date] ?? "")));
  if (gaps || times.some((written) => written !== null && written !== MIDNIGHT)) layout.hasTimes = true;
}

/** How a card statement thanks for the payment that pays it, and no more: other words can say that one was returned, or who it was to. */
export const CARD_PAYMENT = /^(?:payments?\W+received(?:\W+thank you)?|payments?\W+thank you(?:\W+(?:mobile|online|web))?|thank you for your payment)\W*$/i;

/**
 * Whether a file is a card's, when every payment it thanks for has a minus:
 * null when there are none. Most of the rest is then spending without a minus,
 * and no balance says that a minus is money out.
 */
function isCardByPayments(rows: readonly (BalanceRow & { row: StatementRow })[], layout: StatementLayout, column: string, direction: "+" | "-" | null): boolean | null {
  const moved = rows.filter(({ amount }) => amount !== 0);
  const isPayment = ({ row }: { row: StatementRow }) => CARD_PAYMENT.test(cell(row.record, layout, "description") || cell(row.record, layout, "party"));
  const payments = moved.filter(isPayment);
  if (payments.length === 0 || payments.some(({ row }) => amountSign(tidy(row.record[column] ?? "")) !== "-")) return null;
  const spending = moved.filter((row) => !isPayment(row) && row.amount > 0).length;
  return direction !== "+" && spending > (moved.length - payments.length) / 2;
}

/** What a single amount column says about its sign: a number's usual meaning, or null when only the owner can tell. */
function signOf(table: StatementTable, layout: StatementLayout, column: string, rows: readonly (BalanceRow & { row: StatementRow })[], direction: "+" | "-" | null): "out" | "in" | null {
  const signs = new Set(values(table, column).filter((value) => /[1-9]/.test(value)).map(amountSign));
  // When every amount says which way it goes, there is nothing to work out.
  if (!signs.has("none") && (signs.has("+") || signs.has("marked"))) return "out";
  const isCard = isCardByPayments(rows, layout, column, direction);
  if (isCard !== null) return isCard ? "in" : null;
  const negative = rows.filter((row) => row.amount < 0).length;
  const positive = rows.filter((row) => row.amount > 0).length;
  // Most rows are spending. Settle it only when that agrees with the usual minus sign or with the balance.
  if (negative >= positive && direction !== "-") return "out";
  return positive >= negative && direction === "-" ? "in" : null;
}

function decideSign(table: StatementTable, layout: StatementLayout, questions: StatementQuestion[]): void {
  const { amount: column } = layout.roles;
  if (column === undefined) return;
  const files = movements(table, layout);
  const rows = files.flat();
  const direction = layout.roles.balance === undefined ? null : balanceDirection(files);
  const owed = (negativeIs: "out" | "in") => direction && (direction === "+") !== (negativeIs === "out");
  // Zeros, a plus, and amounts marked DR or CR say nothing about the amounts a later file may have without them.
  const signs = new Set(rows.filter(({ amount }) => amount !== 0).map(({ row }) => amountSign(tidy(row.record[column] ?? ""))));
  if (layout.negativeIs === null && !signs.has("-") && !signs.has("none")) {
    layout.balanceOwed ??= owed("out");
    return;
  }
  layout.negativeIs ??= signOf(table, layout, column, rows, direction);
  if (layout.negativeIs === "in") {
    // Beside unsigned spending a plus marks money in. Without any, it's only a positive number.
    layout.plusIsIn ??= signs.has("none") || (signs.has("+") ? false : null);
  }
  if (layout.negativeIs) {
    layout.balanceOwed ??= owed(layout.negativeIs);
    return;
  }
  const option = (label: string, negativeIs: "out" | "in") => ({ label, layout: { ...layout, negativeIs, balanceOwed: owed(negativeIs) } });
  questions.push(askSign(rows, layout, column, option));
}

/** Asks about one transaction, since a sign means nothing on its own. */
function askSign(
  rows: readonly (BalanceRow & { row: StatementRow })[],
  layout: StatementLayout,
  column: string,
  option: (label: string, negativeIs: "out" | "in") => StatementQuestion["options"][number],
): StatementQuestion {
  const telling = rows.filter(({ amount }) => amount !== 0);
  const example = telling.find(({ row }) => amountSign(tidy(row.record[column] ?? "")) === "none") ?? telling.find((row) => row.amount > 0) ?? telling[0];
  const record = example?.row.record ?? {};
  const name = cell(record, layout, "description") || cell(record, layout, "party");
  const positive = (example?.amount ?? 0) > 0;
  return {
    id: "sign",
    text: `Was “${[name, tidy(record[column] ?? "")].filter(Boolean).join(", ")}” money out or money in?`,
    options: [option("Money out", positive ? "in" : "out"), option("Money in", positive ? "out" : "in")],
  };
}

function decideTwoColumns(table: StatementTable, layout: StatementLayout, questions: StatementQuestion[]): void {
  const { moneyIn, moneyOut, balance } = layout.roles;
  if (moneyIn === undefined || moneyOut === undefined) return;
  if (layout.moneyOutNegative === null) {
    const amounts = values(table, moneyOut).map((value) => parseStatementAmount(value, layout.decimal ?? ".")?.units ?? 0).filter((units) => units !== 0);
    if (amounts.length > 0) layout.moneyOutNegative = amounts.filter((units) => units < 0).length > amounts.length / 2;
  }
  if (balance === undefined || layout.balanceOwed !== null) return;
  const rows = table.rows.filter((row) => !row.overflows).flatMap((row) => {
    const amount = readAmount(row.record, layout);
    return typeof amount === "string" ? [] : [{ file: row.file, amount, balance: parseStatementAmount(cell(row.record, layout, "balance"), layout.decimal ?? ".")?.units ?? null, currency: "" }];
  });
  const direction = balanceDirection(byFile(rows, (row) => row.file));
  if (direction !== "-") {
    if (direction) layout.balanceOwed = false;
    return;
  }
  questions.push({
    id: "owed",
    text: "The balance goes up when money goes out. Is it an amount you owe, as on a credit card?",
    options: [
      { label: "Yes, it’s what I owe", layout: { ...layout, balanceOwed: true } },
      { label: "No, money in and out are swapped", layout: { ...layout, moneyOutNegative: null, roles: { ...layout.roles, moneyIn: moneyOut, moneyOut: moneyIn } } },
    ],
  });
}

function decideStatuses(table: StatementTable, layout: StatementLayout, questions: StatementQuestion[]): void {
  const column = layout.roles.status;
  if (column === undefined) return;
  for (const status of [...new Set(values(table, column))].filter((text) => statusOf(text, layout) === null).slice(0, MOST_STATUSES)) {
    const as = (meaning: RowStatus) => ({ ...layout, statuses: { ...layout.statuses, [status.toLowerCase()]: meaning } });
    questions.push({
      id: `status:${status}`,
      text: `Some rows have the status “${status}”. What does it mean?`,
      options: [
        { label: "Finished", detail: "Import them", layout: as("done") },
        { label: "Not final yet", detail: "Leave them out for now", layout: as("pending") },
        { label: "Never went through", detail: "Leave them out", layout: as("declined") },
      ],
    });
  }
}

/** Headers and amounts that may name the currency, for a file with no currency column. */
function moneyTexts(table: StatementTable, layout: StatementLayout): string[] {
  const columns = [layout.roles.amount, layout.roles.moneyOut, layout.roles.moneyIn, layout.roles.balance].filter((name) => name !== undefined);
  return [...columns, ...columns.flatMap((name) => values(table, name).slice(0, 20))];
}

function firstCurrency(texts: readonly string[], find: (text: string) => string | null): string | null {
  for (const text of texts) {
    const code = find(text);
    if (code) return code;
  }
  return null;
}

/** Shown beside the account name, to change, when neither the file nor the account gives a currency. */
const ASSUMED_CURRENCY = "GBP";

function missingRoles(roles: StatementLayout["roles"]): StatementReading["missing"] {
  const missing: StatementReading["missing"] = [];
  if (roles.date === undefined) missing.push("date");
  if (roles.description === undefined && roles.party === undefined) missing.push("description");
  if (roles.amount === undefined && (roles.moneyIn === undefined || roles.moneyOut === undefined)) missing.push("amount");
  return missing;
}

export function sameColumns(a: Pick<StatementLayout, "columns" | "header">, b: Pick<StatementLayout, "columns" | "header">): boolean {
  return a.header === b.header && a.columns.length === b.columns.length && a.columns.every((name, index) => name === b.columns[index]);
}

const SETTLED = ["dateOrder", "hasTimes", "decimal", "negativeIs", "plusIsIn", "moneyOutNegative", "currency"] as const;

const sameRoles = (a: StatementLayout, b: StatementLayout) => COLUMN_ROLES.every((role) => a.roles[role] === b.roles[role]);

/**
 * Whether a layout may read rows differently from the one they were read with.
 * Settling a field doesn't, since no row depended on it, except that a minus
 * meaning money in leaves open what the plus signs before it meant.
 */
export function changesReading(before: StatementLayout, after: StatementLayout): boolean {
  return !sameRoles(before, after) || (before.negativeIs === null && after.negativeIs === "in") ||
    SETTLED.some((field) => before[field] !== null && after[field] !== null && before[field] !== after[field]);
}

/** Whether two layouts read every row alike. */
export function sameReading(a: StatementLayout, b: StatementLayout): boolean {
  return sameRoles(a, b) && SETTLED.every((field) => a[field] === b[field]);
}

/** Fills in what a layout leaves open and the account has settled since it was chosen. */
export function withSettled(layout: StatementLayout, known: StatementLayout): StatementLayout {
  return { ...layout, ...Object.fromEntries(SETTLED.map((field) => [field, layout[field] ?? known[field]])) };
}

/**
 * Settles the account's currency, and returns whether the file itself gives it.
 * One already chosen stays: amounts in another are then refused row by row,
 * rather than changing what every other amount is in.
 */
function decideCurrency(table: StatementTable, layout: StatementLayout, usual: string | null): boolean {
  const texts = moneyTexts(table, layout);
  const named = firstCurrency(texts, currencyIn);
  layout.currency ??= named ?? usual ?? firstCurrency(texts, likelyCurrency) ?? ASSUMED_CURRENCY;
  return layout.roles.currency !== undefined || named === layout.currency;
}

const inBalanceOrder = (rows: readonly ReadRow[]) => rows.map(({ file, line, transaction }) => ({ file, line, ...transaction }));

/** Checks each file against its own balances, then, when they all add up, whether any period is missing between them. */
function readBalances(reading: StatementReading, settled: readonly ReadRow[], unsettled: readonly ReadRow[]): void {
  const { layout } = reading;
  if (layout.roles.balance === undefined) return;
  const owed = layout.balanceOwed ?? false;
  let [checked, breaks, countsPending] = [0, 0, false];
  let first: Extract<StatementReading["balance"], { status: "wrong" }>["first"] | null = null;
  for (const rows of byFile(settled, (row) => row.file)) {
    const alone = checkBalance(inBalanceOrder(rows), owed);
    // Some banks count pending payments in the balance and some don't.
    const pending = unsettled.filter((row) => row.file === rows[0]?.file);
    const together = alone.breaks > 0 && pending.length > 0
      ? checkBalance(inBalanceOrder([...rows, ...pending].sort((a, b) => a.line - b.line)), owed) : alone;
    const result = together.breaks < alone.breaks ? together : alone;
    countsPending ||= result !== alone;
    checked += result.checked;
    breaks += result.breaks;
    if (result.first && !first) {
      const { row, expected, found } = result.first;
      first = { file: row.file, line: row.line, day: row.day, expected: formatBalance(expected, row.currency), found: formatBalance(found, row.currency) };
    }
  }
  if (first) reading.balance = { status: "wrong", checked, breaks, first };
  else {
    if (checked >= 2) reading.balance = { status: "ok" };
    // A pending payment left out here would look like a hole.
    if (!countsPending) reading.gaps = findGaps(byFile(inBalanceOrder(reading.transactions), (row) => row.file), owed);
  }
}

/** The same transaction in two files counts once, by the rules that compare a file with what's stored. */
function mergeFiles(reading: StatementReading, settled: readonly ReadRow[]): void {
  for (const rows of byFile(settled, (row) => row.file)) {
    const earlier = reading.transactions.map((row, index): Stored => ({ eventId: index, transaction: row.transaction }));
    const incoming = rows.map((row) => row.transaction);
    const matches = matchTransactions(incoming, earlier);
    reading.lookalikes += countLookalikes(incoming, earlier, matches);
    const fresh = rows.filter((_, index) => matches.eventIds[index] === null);
    reading.repeated += rows.length - fresh.length;
    reading.transactions = reading.transactions.concat(fresh);
  }
}

function readRows(reading: StatementReading): void {
  const settled: ReadRow[] = [];
  const unsettled: ReadRow[] = [];
  for (const { file, line, record, overflows } of reading.table.rows) {
    const result: RowReading = overflows ? { kind: "rejected", reason: "More values than columns" } : readRow(record, reading.layout);
    switch (result.kind) {
      case "rejected": reading.rejected.push({ file, line, reason: result.reason }); break;
      case "declined": reading.declined++; break;
      case "pending":
        reading.pending++;
        if (result.transaction) unsettled.push({ file, line, record, transaction: result.transaction });
        break;
      case "done": settled.push({ file, line, record, transaction: result.transaction }); break;
    }
  }
  reading.settled = settled;
  mergeFiles(reading, settled);
  readBalances(reading, settled, unsettled);
}

/** Files with the same columns as one table, so each decision is made once from all of them. */
export function combineTables([first, ...others]: readonly [StatementTable, ...StatementTable[]]): StatementTable {
  const tables = [first, ...others];
  return {
    columns: first.columns,
    header: first.header,
    linesAbove: tables.reduce((sum, table) => sum + table.linesAbove, 0),
    linesBelow: tables.reduce((sum, table) => sum + table.linesBelow, 0),
    rows: tables.flatMap((table, file) => table.rows.map((row) => ({ ...row, file }))),
  };
}

/** Settles what these rows can, and adds a question for what only the owner can. Returns whether their dates need an order. */
function decide(table: StatementTable, layout: StatementLayout, questions: StatementQuestion[]): boolean {
  layout.decimal ??= decideDecimal(table, layout.roles, layout.currency);
  decideTimes(table, layout);
  const datesNeedOrder = decideDates(table, layout, questions);
  decideSign(table, layout, questions);
  decideTwoColumns(table, layout, questions);
  return datesNeedOrder;
}

/** Whether a stored row came from a file with these columns, so its cells can be read again. */
export function hasColumns(row: Record<string, string>, { columns }: Pick<StatementLayout, "columns">): boolean {
  const names = Object.keys(row);
  return names.length === columns.length && names.every((name, index) => name === columns[index]);
}

/**
 * Reads a table with the given layout, or works one out. Fields the layout
 * leaves null are decided from the rows when they settle them, and otherwise
 * become questions; no row is read until there are none. `usualCurrency` is the
 * account's, for a file that names none. `stored` are the account's rows to be
 * read again with a layout the owner has changed, so they settle or ask about
 * whatever the file doesn't.
 */
export function readTable(
  table: StatementTable,
  chosen: StatementLayout | null,
  usualCurrency: string | null = null,
  stored: readonly Record<string, string>[] = [],
): StatementReading {
  if (chosen && !sameColumns(chosen, table)) throw new StatementError("This file's columns are different from the ones chosen.");
  const layout: StatementLayout = structuredClone(chosen ?? { ...emptyLayout(table), roles: guessRoles(table) });
  // When every row has a stray delimiter, no choice of columns helps; the rows are reported instead.
  const missing = table.rows.every((row) => row.overflows) ? [] : missingRoles(layout.roles);
  const questions: StatementQuestion[] = [];
  const currencyInFile = decideCurrency(table, layout, usualCurrency);
  const again = stored.filter((record) => hasColumns(record, layout)).map((record, line) => ({ file: 0, line, record, overflows: false }));
  const more: StatementQuestion[] = [];
  if (again.length > 0) {
    // The file goes first. What it can't settle the stored rows may, before anything is asked.
    decide(table, layout, []);
    decide({ ...table, rows: again }, layout, more);
  }
  const datesNeedOrder = decide(table, layout, questions);
  questions.push(...more.filter(({ id }) => !questions.some((question) => question.id === id)));
  decideStatuses(table, layout, questions);
  const reading: StatementReading = {
    table, layout, missing, questions, datesNeedOrder, currencyInFile,
    transactions: [], settled: [], repeated: 0, lookalikes: 0, pending: 0, declined: 0, rejected: [], balance: { status: "none" }, gaps: [],
  };
  if (missing.length === 0 && questions.length === 0) readRows(reading);
  return reading;
}

export function readStatement(bytes: Uint8Array, chosen: StatementLayout | null): StatementReading {
  return readTable(findTable(decodeStatement(bytes)), chosen);
}
