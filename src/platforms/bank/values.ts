/** Reads the dates and amounts banks write, or returns null rather than guess. */

import { zonedInstant } from "../call-recordings/filename";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAY = /^(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\.?,?\s+/i;
const TIME = /(?:^|[T\s,]+)(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*([ap]m)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i;

export interface StatementDate {
  /** YYYY-MM-DD as the statement gives it. */
  day: string;
  /** HH:MM:SS as written, or null for a date alone. */
  time: string | null;
  /** The offset written with the time, such as "Z" or "+01:00". */
  offset: string | null;
}

function calendarDay(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

const fullYear = (year: string) => (year.length === 4 ? Number(year) : Number(year) + (Number(year) >= 70 ? 1900 : 2000));

function monthNumber(name: string): number | null {
  const lower = name.toLowerCase();
  const index = MONTHS.findIndex((month) => month === lower || month.slice(0, 3) === lower || (lower === "sept" && month === "september"));
  return index === -1 ? null : index + 1;
}

/** A date's parts, or for one like 01/02/2026 the two numbers whose order isn't known. */
function dateParts(text: string): { day: string } | { first: number; second: number; year: number } | null {
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text) ?? /^((?:19|20)\d{2})(\d{2})(\d{2})$/.exec(text);
  if (match) {
    const day = calendarDay(Number(match[1]), Number(match[2]), Number(match[3]));
    return day ? { day } : null;
  }
  match = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4}|\d{2})$/.exec(text);
  if (match) return { first: Number(match[1]), second: Number(match[2]), year: fullYear(match[3] ?? "") };
  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)?[-/. ]*([a-z]{3,9})\.?,?[-/. ]*(\d{4}|\d{2})$/i.exec(text);
  const monthFirst = /^([a-z]{3,9})\.?[-/. ]*(\d{1,2})(?:st|nd|rd|th)?,?[-/. ]+(\d{4}|\d{2})$/i.exec(text);
  const month = monthNumber(dayFirst?.[2] ?? monthFirst?.[1] ?? "");
  if (!month) return null;
  const day = calendarDay(fullYear(dayFirst?.[3] ?? monthFirst?.[3] ?? ""), month, Number(dayFirst?.[1] ?? monthFirst?.[2]));
  return day ? { day } : null;
}

function clock(match: RegExpExecArray): string | null {
  let hour = Number(match[1]);
  const half = match[4]?.toLowerCase();
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half === "pm" ? 12 : 0);
  }
  if (hour > 23 || Number(match[2]) > 59 || Number(match[3] ?? 0) > 59) return null;
  return `${String(hour).padStart(2, "0")}:${match[2]}:${match[3] ?? "00"}`;
}

/** Longer than any date or amount, and short enough that a damaged file can't make the patterns below crawl. */
const LONGEST_VALUE = 64;

/** Splits "15 Jan 2026 09:30" into its date text and its time, if any. */
function splitTime(raw: string): { date: string; time: string | null; offset: string | null } | null {
  if (raw.length > LONGEST_VALUE) return null;
  const text = raw.trim().replace(WEEKDAY, "").replace(/\s+/g, " ");
  const match = TIME.exec(text);
  if (!match) return { date: text, time: null, offset: null };
  const time = clock(match);
  return time ? { date: text.slice(0, match.index), time, offset: match[5] ?? null } : null;
}

/** Which orders a date written as two numbers and a year allows; "any" when it needs none, null when it isn't a date. */
export function dateOrders(raw: string): "any" | { dmy: boolean; mdy: boolean } | null {
  const split = splitTime(raw);
  const parts = split && dateParts(split.date);
  if (!parts) return null;
  if ("day" in parts) return "any";
  const dmy = calendarDay(parts.year, parts.second, parts.first) !== null;
  const mdy = calendarDay(parts.year, parts.first, parts.second) !== null;
  return dmy || mdy ? { dmy, mdy } : null;
}

export function parseStatementDate(raw: string, order: "dmy" | "mdy" | null, timeCell = ""): StatementDate | null {
  const split = splitTime(raw);
  const parts = split && dateParts(split.date);
  if (!split || !parts) return null;
  let day: string | null;
  if ("day" in parts) day = parts.day;
  else if (order === null) return null;
  else day = order === "dmy" ? calendarDay(parts.year, parts.second, parts.first) : calendarDay(parts.year, parts.first, parts.second);
  if (!day) return null;
  let { time, offset } = split;
  if (timeCell.trim()) {
    const match = timeCell.length > LONGEST_VALUE ? null : TIME.exec(timeCell.trim());
    const cell = match && match.index === 0 ? clock(match) : null;
    if (!cell) return null;
    time = cell;
    offset = match?.[5] ?? null;
  }
  return { day, time, offset: time ? offset : null };
}

export const MIDNIGHT = "00:00:00";

/** The time written with a date or in its own cell, if there is one that can be read. */
export function writtenTime(dateCell: string, timeCell: string): string | null {
  if (timeCell.length > LONGEST_VALUE) return null;
  const match = TIME.exec(timeCell.trim());
  return match ? clock(match) : splitTime(dateCell)?.time ?? null;
}

/**
 * The event timestamp. A date alone is anchored to midnight UTC, as
 * `parseAmexDate` explains; a time without an offset is the host's local time.
 */
export function statementTimestamp(date: StatementDate, timeZone: string): string {
  if (!date.time) return `${date.day}T00:00:00Z`;
  if (date.offset) {
    const offset = /^[+-]/.test(date.offset) ? date.offset.replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2") : "Z";
    return new Date(`${date.day}T${date.time}${offset}`).toISOString();
  }
  const [year, month, day] = date.day.split("-").map(Number) as [number, number, number];
  const [hour, minute, second] = date.time.split(":").map(Number) as [number, number, number];
  return zonedInstant({ year, month, day, hour, minute, second }, timeZone).toISOString();
}

/** Shown for a description the bank has replaced with asterisks. The original stays in the stored row. */
export const HIDDEN_DESCRIPTION = "Description hidden by the bank";
export const NO_DESCRIPTION = "Unknown";

export const isHidden = (text: string) => /^\*[*\s]*$/.test(text);

/** Amounts are whole ten-thousandths, so sums and comparisons are exact. */
export const UNITS = 10_000;

const SYMBOLS: Readonly<Record<string, string>> = { "£": "GBP", "€": "EUR", "₹": "INR" };
/** Symbols several currencies share, with the one to suggest. */
const SHARED_SYMBOLS: Readonly<Record<string, string>> = { $: "USD", "¥": "JPY" };
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

export function isCurrency(code: string): boolean {
  return CURRENCIES.has(code);
}

const bySymbol = (text: string, symbols: Readonly<Record<string, string>>) =>
  Object.entries(symbols).find(([symbol]) => text.includes(symbol))?.[1] ?? null;

/** The currency a header or amount names, by code or by a symbol only it uses. */
export function currencyIn(text: string): string | null {
  return text.match(/\b[A-Z]{3}\b/g)?.find(isCurrency) ?? bySymbol(text, SYMBOLS);
}

/** A likely currency for a symbol several share, such as $. */
export function likelyCurrency(text: string): string | null {
  return bySymbol(text, SHARED_SYMBOLS);
}

/** An amount's digits and sign, without its currency, brackets or DR/CR marker. */
function bareAmount(raw: string): { digits: string; negative: boolean; marked: boolean; plus: boolean } | null {
  if (raw.length > LONGEST_VALUE) return null;
  let text = raw.trim().replace(/^="(.*)"$/, "$1").replace(/[\u2212\u2012\u2013\u2014]/g, "-").replace(/[\u00a0\u2009\u202f]/g, " ");
  const marker = /(?:^|[\d\s)])(dr|cr)\.?$/i.exec(text)?.[1]?.toLowerCase();
  if (marker) text = text.replace(/(dr|cr)\.?$/i, "");
  text = text.replace(/\b[A-Z]{3}\b|\p{Sc}/gu, "").trim();
  const bracketed = /^\((.*)\)$/.exec(text);
  if (bracketed) text = (bracketed[1] ?? "").trim();
  const signed = /^([+-]?)\s*([\d.,' ]*\d)\s*(-?)$/.exec(text);
  if (!signed) return null;
  const minus = signed[1] === "-" || signed[3] === "-";
  return { digits: signed[2] ?? "", negative: marker ? marker === "dr" : bracketed !== null || minus, marked: marker !== undefined, plus: signed[1] === "+" };
}

/** Reads an amount as ten-thousandths, or returns null when it isn't one written with this decimal mark. */
export function parseStatementAmount(raw: string, decimal: "." | ","): { units: number; marked: boolean } | null {
  const bare = bareAmount(raw);
  if (!bare) return null;
  const mark = decimal === "." ? "\\." : ",";
  const group = decimal === "." ? "[,' ]" : "[.' ]";
  const pattern = new RegExp(`^(\\d{1,3}(?:${group}\\d{2,3})*${group}\\d{3}|\\d+)?(?:${mark}(\\d{1,4}))?$`);
  const match = pattern.exec(bare.digits);
  if (!match || (match[1] === undefined && match[2] === undefined)) return null;
  const whole = Number((match[1] ?? "0").replace(/\D/g, ""));
  const units = whole * UNITS + Number((match[2] ?? "").padEnd(4, "0"));
  if (!Number.isSafeInteger(units)) return null;
  return { units: bare.negative && units !== 0 ? -units : units, marked: bare.marked };
}

/** How an amount says which way it goes: a sign, brackets or a DR/CR marker, if anything. */
export function amountSign(raw: string): "+" | "-" | "marked" | "none" {
  const bare = bareAmount(raw);
  if (bare?.marked) return "marked";
  return bare?.negative ? "-" : bare?.plus ? "+" : "none";
}

/** Whether text is an amount under either decimal mark. */
export function looksLikeAmount(raw: string): boolean {
  return parseStatementAmount(raw, ".") !== null || parseStatementAmount(raw, ",") !== null;
}

/** Whether two cells may be one amount such as 3,200.00 or 12,50 that its unquoted comma has cut in two, and whether decimals show it. */
export function cutAmount(first: string, second: string): "decimals" | "digits" | null {
  const whole = bareAmount(first)?.digits ?? "";
  if (!/^\d+$/.test(whole) || !/^\s*\d/.test(second)) return null;
  const rest = bareAmount(second)?.digits ?? "";
  if (whole.length <= 3 && /^\d{3}\.\d+$/.test(rest)) return "decimals";
  return /^\d{2}$/.test(rest) || (whole.length <= 3 && /^\d{3}$/.test(rest)) ? "digits" : null;
}

/** How many decimal places a currency has: three for a few, such as the Kuwaiti dinar. */
export function decimalPlaces(currency: string): number {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
}

/** The decimal mark a set of amounts uses, or null when none has a separator. A lone one before three digits groups thousands, unless `places` says otherwise. */
export function detectDecimal(values: readonly string[], places = 2): "." | "," | null {
  let separated = false;
  let dot = 0;
  let comma = 0;
  let weakComma = 0;
  for (const value of values) {
    const digits = bareAmount(value)?.digits ?? "";
    const last = Math.max(digits.lastIndexOf("."), digits.lastIndexOf(","));
    if (last === -1) continue;
    separated = true;
    const mark = digits[last];
    const other = mark === "." ? "," : ".";
    const tail = digits.length - last - 1;
    const alone = digits.indexOf(mark ?? "") === last;
    if (digits.includes(other) || (alone && (tail !== 3 || places === 3 || /^0\D/.test(digits)))) mark === "." ? dot++ : comma++;
    else if (mark === ".") weakComma++;
  }
  if (!separated) return null;
  if (dot !== comma) return dot > comma ? "." : ",";
  return dot === 0 && weakComma > 0 ? "," : ".";
}

export function formatAmount(units: number, currency: string): string {
  const text = new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(Math.abs(units) / UNITS);
  return `${units < 0 ? "-" : "+"}${text}`;
}

export function formatBalance(units: number, currency: string): string {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(units / UNITS);
}
