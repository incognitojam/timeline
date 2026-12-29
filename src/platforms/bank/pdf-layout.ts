/**
 * Finds the tables of transactions in a PDF statement, from where its text sits
 * on the page, and writes each as the CSV the rest of the importer reads.
 *
 * A line with an amount under a money heading is a transaction. Its date is its
 * own or the last one above it, and lines of text around it are its description.
 * What the statement says about each table is kept too, to check it against.
 */

import type { ColumnRole, StatedAmounts } from "./shared/statement";
import { headerWords, plainHeader, StatementError } from "./table";
import { currencyIn } from "./values";

/** A piece of text, in points from the page's left edge and top. */
export interface PdfText {
  text: string;
  left: number;
  right: number;
  y: number;
  size: number;
}

export interface PdfTable {
  /** What is printed over the table, such as the account's or a savings account's name. */
  title: string;
  /** The title without any dates, which tells the same table in another month's statement. */
  key: string;
  csv: string;
  /** The page each line of `csv` came from. */
  pages: number[];
  stated: StatedAmounts;
  /** Its dates have no year, and what is printed elsewhere gives more than one that would do. */
  unclearYear: boolean;
}

interface Phrase {
  text: string;
  left: number;
  right: number;
}

interface Line {
  y: number;
  size: number;
  phrases: Phrase[];
}

interface Heading extends Phrase {
  role: ColumnRole | null;
}

const MONEY_ROLES = ["moneyOut", "moneyIn", "amount", "balance"] as const;
type MoneyRole = (typeof MONEY_ROLES)[number];
const isMoneyRole = (role: ColumnRole | null): role is MoneyRole => MONEY_ROLES.some((money) => money === role);

/** Longer than any amount, date or label, so the patterns below are never tried on a page of run-together text. */
const LONGEST_PHRASE = 200;

const SIGN = String.raw`[-+\u2212\u2013]`;
/** Thousands set apart by spaces. After other text, only a sign or a symbol shows that the first digits belong to the amount. */
const SPACED = String.raw`\d{1,3}(?: \d{3})+[.,]\d{2}`;
const PLAIN = String.raw`\d[\d,.']*[.,]\d{2}`;
const SYMBOL = String.raw`\p{Sc}\s?${SIGN}?(?:${SPACED}|\d[\d,.']*)`;
const BRACKETS = String.raw`\(\s?(?:${SYMBOL}|${SPACED}|${PLAIN})\s?\)`;
/** A symbol, a minus or a mark can also come after the digits. */
const MARK = String.raw`(?:\s?\p{Sc})?(?:\s?[-\u2212\u2013])?(?:\s?(?:DR?|CR?|OD|dr|cr|Dr|Cr|od))?`;
const IS_MONEY = new RegExp(`^(?:${SIGN}?\\s?(?:${SYMBOL}|${SPACED}|${PLAIN})|${BRACKETS})${MARK}$`, "u");
const ENDS_IN_MONEY = new RegExp(`(?:\\s|(?<=[\\p{L}\\d])(?=${SIGN}?\\p{Sc}))((?:${SIGN}\\s?(?:${SYMBOL}|${SPACED}|${PLAIN})|${SYMBOL}|${PLAIN}|${BRACKETS})${MARK})$`, "u");
/** The start of an amount whose thousands are set apart, printed as a piece of its own. */
const FIRST_DIGITS = new RegExp(`^${SIGN}?\\s?\\p{Sc}?\\s?\\d{1,3}(?: \\d{3})*$`, "u");
const isMoney = ({ text }: Phrase) => text.length <= LONGEST_PHRASE && IS_MONEY.test(text);

/** The last item that passes, and where it is. */
const lastIndex = <T>(items: readonly T[], test: (item: T) => boolean) => items.reduce((found, item, index) => (test(item) ? index : found), -1);
const findLast = <T>(items: readonly T[], test: (item: T) => boolean) => items[lastIndex(items, test)];

/** Letters alone, since a PDF can lose the spaces between words. */
const letters = (text: string) => plainHeader(text).replace(/[^a-z]/g, "");
const wordsOf = (phrases: readonly Phrase[]) => phrases.map(({ text }) => text).join(" ");

// Lines

/** Takes an amount off the end of the text it is printed close to. */
function splitMoney(phrase: Phrase): Phrase[] {
  const money = phrase.text.length <= LONGEST_PHRASE && !isMoney(phrase) ? ENDS_IN_MONEY.exec(phrase.text)?.[1] : undefined;
  if (!money) return [phrase];
  const text = phrase.text.slice(0, -money.length).trim();
  const width = (phrase.right - phrase.left) / phrase.text.length;
  return [...splitMoney({ text, left: phrase.left, right: phrase.left + text.length * width }), { text: money, left: phrase.right - money.length * width, right: phrase.right }];
}

/** Groups a page's text into lines, and each line into phrases with a clear space between them. */
function toLines(items: readonly PdfText[]): Line[] {
  const groups: PdfText[][] = [];
  for (const item of items.filter(({ text }) => text.trim()).sort((a, b) => a.y - b.y)) {
    const group = groups.at(-1);
    if (group?.[0] && item.y - group[0].y <= item.size * 0.4) group.push(item);
    else groups.push([item]);
  }
  return groups.map((group) => {
    const phrases: Phrase[] = [];
    for (const { text, left, right, size } of group.sort((a, b) => a.left - b.left)) {
      const before = phrases.at(-1);
      const gap = before ? left - before.right : 0;
      // An amount printed right up against a description is still a phrase of its own.
      const apart = IS_MONEY.test(text.slice(0, LONGEST_PHRASE)) && /[\p{L}\d]$/u.test(before?.text ?? "") && !(FIRST_DIGITS.test(before?.text.slice(0, LONGEST_PHRASE) ?? "") && /^\d{3}\D/.test(text));
      if (before && gap <= size * 0.6 && !apart) {
        before.text += `${gap > size * 0.12 ? " " : ""}${text}`;
        before.right = Math.max(before.right, right);
      } else phrases.push({ text, left, right });
    }
    const tidy = phrases.map((phrase) => ({ ...phrase, text: phrase.text.replace(/\s+/g, " ").trim() }));
    return { y: group[0]?.y ?? 0, size: Math.max(...group.map(({ size }) => size)), phrases: tidy.flatMap(splitMoney) };
  });
}

// Headings

const HEADING_ROLES: readonly ColumnRole[] = ["date", ...MONEY_ROLES, "description"];

/** The line's headings, when it names a date and money in, out or both ways. */
function toHeadings({ phrases }: Line): Heading[] | null {
  const headings = phrases.map((phrase): Heading => ({
    ...phrase, role: HEADING_ROLES.find((role) => headerWords(role).some((known) => known.replaceAll(" ", "") === letters(phrase.text))) ?? null,
  }));
  return headings[0]?.role === "date" && headings.some(({ role }) => isMoneyRole(role) && role !== "balance") ? headings : null;
}

const sameHeadings = (a: readonly Heading[], b: readonly Heading[]) =>
  a.length === b.length && a.every(({ text }, index) => letters(text) === letters(b[index]?.text ?? ""));

const isText = ({ role }: Heading) => role === null || role === "description";

const NAMES: Partial<Record<ColumnRole, string>> = { date: "Date", moneyIn: "Money in", moneyOut: "Money out", amount: "Amount", balance: "Balance" };

/**
 * One name for each kind of column, so that lost spaces don't make the next
 * statement's columns look different. No CSV has the description's, since what
 * an account's CSVs say about signs doesn't hold for its PDFs.
 */
function columnNames(headings: readonly Heading[]): string[] {
  const width = (heading: Heading) => (headings[headings.indexOf(heading) + 1]?.left ?? heading.left) - heading.left;
  const described = headings.find(({ role }) => role === "description") ?? headings.filter(isText).sort((a, b) => width(b) - width(a))[0];
  return headings.map((heading) => {
    if (heading === described) return "Description (PDF)";
    const name = (heading.role && NAMES[heading.role]) ?? heading.text;
    const currency = isMoneyRole(heading.role) ? currencyIn(heading.text) ?? /\p{Sc}/u.exec(heading.text)?.[0] : null;
    return currency ? `${name} (${currency})` : name;
  });
}

// What the statement says about a table

const LABELS: Record<keyof StatedAmounts, RegExp> = {
  opening: /^(?:(?:opening|starting|start|previous)balance|(?:balance)?broughtforward)$/,
  closing: /^(?:(?:closing|ending|end|final|new)balance|(?:balance)?carriedforward)$/,
  moneyIn: /^(?:(?:money|payments?)?(?:paid)?in|incomings?|deposits|credits|moneyreceived)$/,
  moneyOut: /^(?:(?:money|payments?)?(?:paid)?out|outgoings?|withdrawals|debits|moneyspent)$/,
};
const KINDS = ["opening", "closing", "moneyIn", "moneyOut"] as const;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** A month alone or shortened, and no other word that starts like one. */
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const LABEL_PADDING = new RegExp(String.raw`\b${MONTH}\b|\b(?:your|the|total|account|statement|on|at|as|of|this|period)\b`, "gi");

/** Which figure a label names, whatever date or small words come with it. */
function statedBy(label: string): keyof StatedAmounts | null {
  if (label.length > LONGEST_PHRASE) return null;
  const words = letters(label.replace(LABEL_PADDING, " ")).replace(/^total/, "");
  return KINDS.find((kind) => LABELS[kind].test(words)) ?? null;
}

/** Writes an overdrawn or credit mark the way amounts are read elsewhere. */
const marked = (text: string) => text.replace(/\s*(?:OD|DR?)$/i, " DR").replace(/\s*CR?$/i, " CR");

const overlap = (a: Phrase, b: Phrase) => Math.min(a.right, b.right) - Math.max(a.left, b.left);

/** More of one figure than any statement prints. */
const MOST_FIGURES = 20;
const distinct = (figures: readonly string[]) => [...new Set(figures)].slice(0, MOST_FIGURES);

/** The figures these lines give: an amount beside a label that names it, or under one, as in a row of summary boxes. */
function figuresIn(lines: readonly Line[]): StatedAmounts {
  const stated: StatedAmounts = { opening: [], closing: [], moneyIn: [], moneyOut: [] };
  lines.forEach((line, at) => {
    const above = lines[at - 1];
    const labels = above && line.y > above.y && line.y - above.y < line.size * 3 ? above.phrases : [];
    line.phrases.forEach((phrase, index) => {
      if (!isMoney(phrase)) return;
      const kind = statedBy(line.phrases[index - 1]?.text ?? "") ?? statedBy(labels.find((label) => overlap(label, phrase) > 0)?.text ?? "");
      if (kind) stated[kind].push(marked(phrase.text));
    });
  });
  return stated;
}

// Tables

/** The part of a table on one page. `shift` is how far it is to the right of the table's first page. */
interface Block {
  page: number;
  shift: number;
  lines: Line[];
}

interface Section {
  title: string;
  /** What is printed between the title and the headings, which can tell tables with one title apart. */
  detail: string;
  headings: Heading[];
  blocks: Block[];
  /** Lines over the table, which may say something about it. */
  about: Line[];
  /** It has no figures of its own to show that it isn't the table before it carried on, which only the balance can then say. */
  mayCarryOn: boolean;
}

/** Titles are cut to this many characters. */
export const LONGEST_TITLE = 80;

/** The nearest text over a table that is larger than its headings, or else the nearest that isn't a figure's label. */
function titleOf(above: readonly Line[], headings: Line, seen: ReadonlySet<string>): Pick<Section, "title" | "detail"> & { large: boolean; renamed: boolean } {
  const named = above.filter(({ phrases }) => /\p{L}{3}/u.test(nameOf(wordsOf(phrases))) && !phrases.some((phrase) => isMoney(phrase) || statedBy(phrase.text) !== null));
  const large = lastIndex(named, ({ size }) => size > headings.size * 1.1);
  const unseen = named.findIndex(({ phrases }) => !seen.has(nameOf(wordsOf(phrases))));
  // Over a later table, the first line not printed before is what is new about it.
  const [at] = [large, seen.size > 0 ? unseen : -1, named.length - 1].filter((index) => index !== -1);
  const text = (lines: readonly Line[]) => lines.map(({ phrases }) => wordsOf(phrases)).join(" ").slice(0, LONGEST_TITLE);
  return { title: text(named.slice(at, (at ?? 0) + 1)), detail: text(named.slice((at ?? 0) + 1)), large: large !== -1, renamed: unseen !== -1 };
}

const isNear = (a: Line, b: Line) => Math.abs(a.y - b.y) <= Math.max(a.size, b.size) * 2.5;

/** Takes the lines after a block's last row and its description, which introduce another table lower on the same page. */
function takeTail(block: Block, headings: readonly Heading[]): Line[] {
  const balance = headings.find(({ role }) => role === "balance");
  const isRow = (line: Line) => {
    const amounts = line.phrases.filter(isMoney);
    if (amounts.length > 0 && STARTS_WITH_DATE.test(line.phrases[0]?.text.slice(0, LONGEST_PHRASE) ?? "")) return true;
    const figures = figuresIn([line]);
    const underBalance = balance !== undefined && amounts.some((phrase) => overlap({ ...phrase, left: phrase.left - block.shift, right: phrase.right - block.shift }, balance) > 0);
    return amounts.length > 0 && (KINDS.every((kind) => figures[kind].length === 0) || (underBalance && (amounts.length === 2 || figures.moneyIn.length + figures.moneyOut.length === 0)));
  };
  let end = lastIndex(block.lines, isRow) + 1;
  const textStart = (headings[1]?.left ?? 0) + block.shift;
  for (let line = block.lines[end], last = block.lines[end - 1]; line && last && isNear(last, line) && (line.phrases[0]?.left ?? 0) >= textStart - line.size; last = line, line = block.lines[end]) end++;
  return block.lines.splice(end);
}

/** A title as it is compared: without dates, a page's number or spaces, which a PDF can lose. */
const nameOf = (title: string) => keyOf(title.slice(0, LONGEST_PHRASE)).replace(/\b(?:page|sheet) \d+(?: of)?(?: \d+)?\b|\bcontinued\b/g, "").replaceAll(" ", "");

/**
 * The table that headings begin, or null when they carry `current` on. They
 * do that on another page, unless new totals, another opening balance or a line
 * not printed before comes first. After such a line on the same page they never
 * do. Where no balance is printed to say, only a large one counts.
 */
function newSection(current: Section | undefined, line: Line, headings: Heading[], above: readonly Line[], samePage: boolean, titles: ReadonlySet<string>): Section | null {
  const { large, renamed: unseen, ...named } = titleOf(above, line, titles);
  const section = (mayCarryOn: boolean): Section => ({ ...named, headings, blocks: [], about: [], mayCarryOn });
  if (!current || !sameHeadings(current.headings, headings)) return section(false);
  const known = Object.values(figuresIn(current.about)).flat();
  const { opening, moneyIn, moneyOut } = figuresIn(above);
  const figures = [...opening, ...moneyIn, ...moneyOut];
  if (figures.some((figure) => !known.includes(figure)) || (figures.length > 0 && named.title !== current.title)) return section(false);
  const renamed = large ? !titles.has(nameOf(named.title)) || !["", nameOf(current.detail)].includes(nameOf(named.detail)) : unseen;
  if (samePage) return section(!renamed);
  return renamed && (large || headings.some(({ role }) => role === "balance")) ? section(true) : null;
}

/** Adds the part of a table that these headings begin on a page. */
function startBlock(section: Section, headings: readonly Heading[], page: number, above: readonly Line[]): Block {
  const block: Block = { page, shift: (headings[0]?.left ?? 0) - (section.headings[0]?.left ?? 0), lines: [] };
  section.about.push(...above);
  section.blocks.push(block);
  return block;
}

function findSections(pages: readonly (readonly Line[])[]): { sections: Section[]; loose: { page: number; lines: Line[] }[] } {
  const sections: Section[] = [];
  const loose: { page: number; lines: Line[] }[] = [];
  const titles = new Set<string>();
  /** Pages before the first headings. */
  const early: { page: number; lines: Line[] }[] = [];
  for (const [index, lines] of pages.entries()) {
    let above: Line[] = [];
    let block: Block | undefined;
    for (const line of lines) {
      const headings = toHeadings(line);
      if (!headings) {
        (block?.lines ?? above).push(line);
        continue;
      }
      const last = sections.at(-1);
      if (block && last) above = takeTail(block, last.headings);
      if (!last) above = [...early.flatMap(({ lines: printed }) => printed), ...above];
      const next = newSection(last, line, headings, above, block !== undefined, titles);
      // What is over the first headings on a page can be more of the table before.
      if (!last) loose.push(...early);
      else if (!block) loose.push({ page: index + 1, lines: above.filter(({ phrases }) => !titles.has(nameOf(wordsOf(phrases)))) });
      if (next) sections.push(next);
      const section = next ?? last;
      if (!section) continue;
      for (const { phrases } of above) titles.add(nameOf(wordsOf(phrases)));
      block = startBlock(section, headings, index + 1, above);
    }
    if (!block) (sections.length === 0 ? early : loose).push({ page: index + 1, lines: above });
  }
  return { sections, loose };
}

/**
 * Amounts line up by their right edge, so those that share one are a column,
 * however narrow some of them are, and it belongs to the heading it sits under.
 * One among them that is under none is "none"; one in the text is null.
 */
interface Columns {
  roleOf: (phrase: Phrase, shift: number) => MoneyRole | "none" | null;
  edges: readonly number[];
}

function findColumns({ headings, blocks }: Section): Columns {
  const money = headings.filter(({ role }) => isMoneyRole(role));
  const start = Math.min(...money.map(({ left }) => left));
  const columns: (Phrase & { size: number })[] = [];
  const amounts = blocks.flatMap(({ shift, lines }) => lines.flatMap(({ size, phrases }) =>
    phrases.filter((phrase) => isMoney(phrase) && phrase.right - shift > start).map(({ text, left, right }) => ({ text, left: left - shift, right: right - shift, size }))));
  for (const amount of amounts.sort((a, b) => a.right - b.right)) {
    const column = columns.at(-1);
    if (column && amount.right - column.right <= amount.size * 0.4) {
      column.left = Math.min(column.left, amount.left);
      column.right = amount.right;
    } else columns.push({ ...amount });
  }
  const roles = columns.map((column) => {
    const nearest = [...money].sort((a, b) => overlap(column, b) - overlap(column, a))[0];
    return { right: column.right, role: nearest && isMoneyRole(nearest.role) && overlap(column, nearest) > -column.size * 2 ? nearest.role : "none" as const };
  });
  return {
    roleOf: ({ right }, shift) => (right - shift > start ? roles.find((column) => right - shift <= column.right + 0.01)?.role : null) ?? null,
    edges: columns.map(({ right }) => right),
  };
}

// Rows

const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?[\s-]*${MONTH}`;
const NUMERIC_DATE = String.raw`\d{1,2}[/.-]\d{1,2}[/.-](?:\d{4}|\d{2})`;
const STARTS_WITH_DATE = new RegExp(String.raw`^(?:\d{4}-\d{2}-\d{2}|${NUMERIC_DATE}|${DAY}(?:[\s,-]*(?:\d{4}|\d{2})(?!\d))?)(?=\s|$|(?<=\d{4})\p{L})`, "iu");
const IS_DAY = new RegExp(`^${DAY}$`, "i");

interface Entry {
  page: number;
  shift: number;
  line: Line;
  date: string | null;
  text: Phrase[];
  /** Something is printed where amounts go that isn't one, or is under no heading. */
  unclear: boolean;
  money: Partial<Record<MoneyRole, string>>;
}

function toEntry(line: Line, { page, shift }: Pick<Block, "page" | "shift">, headings: readonly Heading[], { roleOf }: Columns): Entry {
  const entry: Entry = { page, shift, line, date: null, text: [], unclear: false, money: {} };
  const textStart = (headings[1]?.left ?? Number.POSITIVE_INFINITY) + shift;
  const moneyStart = Math.min(...headings.filter(({ role }) => isMoneyRole(role)).map(({ left }) => left)) + shift - line.size * 2;
  line.phrases.forEach((phrase, index) => {
    const role = isMoney(phrase) ? roleOf(phrase, shift) : null;
    if (role === "none" || (role === null && phrase.left > moneyStart && /\d/.test(phrase.text))) entry.unclear = true;
    else if (role && entry.money[role] === undefined) {
      entry.money[role] = marked(phrase.text);
      return;
    }
    const inDateColumn = index === 0 && phrase.left < textStart - line.size;
    const date = inDateColumn ? STARTS_WITH_DATE.exec(phrase.text.slice(0, LONGEST_PHRASE))?.[0] : undefined;
    if (date) entry.date = date;
    const text = phrase.text.slice(date?.length ?? 0).trim();
    if (text) entry.text.push(date ? { text, left: phrase.right - (text.length * (phrase.right - phrase.left)) / phrase.text.length, right: phrase.right } : phrase);
  });
  return entry;
}

const hasMoney = ({ money }: Entry) => Object.keys(money).length > 0;

/** Whether a row has one amount and a balance, as a transaction does. */
const isWhole = ({ money: { balance, ...amounts } }: Entry) => balance !== undefined && Object.keys(amounts).length === 1;

/**
 * The figure a row states instead of a transaction: a balance, or an undated
 * total. A total leaves the balance where it was: when the row's own differs
 * from `last`, it is a transaction, whatever it is called. `begun` is when the
 * line above gives the date for it.
 */
function figureOf(entry: Entry, last: string | undefined, begun: boolean): keyof StatedAmounts | "total" | null {
  if (!hasMoney(entry)) return null;
  const label = wordsOf(entry.text);
  const kind = statedBy(label);
  if ((kind === "opening" || kind === "closing") && Object.keys(entry.money).length === 1) return kind;
  if (entry.date !== null || begun || (isWhole(entry) && last !== undefined && units(entry.money.balance) !== units(last))) return null;
  return kind ?? (/^(?:sub)?totals?$/.test(letters(label)) ? "total" : null);
}

interface Row {
  page: number;
  /** Empty when none is printed yet. Null for what looks like a transaction and can't be read as one, which is then counted as unreadable. */
  date: string | null;
  entries: Entry[];
}

/** The lines that follow on from one another, starting next to `from`. */
function joined(from: Entry | undefined, lines: readonly Entry[]): Entry[] {
  let last = from;
  const end = lines.findIndex((entry) => {
    const apart = !last || last.page !== entry.page || !isNear(last.line, entry.line);
    last = entry;
    return apart;
  });
  return lines.slice(0, end === -1 ? lines.length : end);
}

/**
 * Splits the lines between two transactions into the end of one description and
 * the start of the next, at the widest gap. When lines are evenly spaced, or
 * amounts are printed on a description's last line, they all go one way.
 */
function share(before: Entry | undefined, between: readonly Entry[], after: Entry | undefined, amountsLast: boolean): { end: Entry[]; start: Entry[] } {
  const down = joined(before, between);
  const up = joined(after, [...between].reverse()).reverse();
  if (amountsLast) return { end: [], start: after ? between.filter((entry) => down.includes(entry) || up.includes(entry)) : [] };
  if (!before || !after || down.length < between.length || up.length < between.length) return { end: down, start: up.filter((entry) => !down.includes(entry)) };
  const all = [before, ...between, after];
  const gaps = all.slice(1).map((entry, index) => entry.line.y - (all[index]?.line.y ?? 0));
  const widest = Math.max(...gaps);
  const split = widest > Math.min(...gaps) * 1.2 ? gaps.indexOf(widest) : between.length;
  return { end: between.slice(0, split), start: between.slice(split) };
}

/** Whether a line gives a date and no amount, so that the next one's is its own. */
const begins = (entry: Entry | undefined, next: Entry) => entry !== undefined && entry.date !== null && !hasMoney(entry) && entry.page === next.page && isNear(entry.line, next.line);

interface Listed {
  entry: Entry;
  figure: ReturnType<typeof figureOf>;
  /** Printed after the row that closes the table on its page. */
  ended: boolean;
}

interface Sums {
  in: number;
  out: number;
}

function addTo(sums: Sums, money: Entry["money"]): void {
  const change = changeIn(money) || 0;
  sums[change > 0 ? "in" : "out"] += Math.abs(change);
}

/** Whether a row called a total is one of what is above it, rather than a purchase from somewhere of that name. A balance has already told. */
function isTotalOf(sums: Sums, { balance, ...amounts }: Entry["money"]): boolean {
  const [only, ...others] = Object.values(amounts);
  return balance !== undefined || others.length > 0 || [sums.in, sums.out, Math.abs(sums.in - sums.out)].includes(Math.abs(units(only)));
}

/** Every line of a table's blocks, and what they say about it. `lastBalance` is that of a table it may carry on. */
function listEntries({ headings, blocks, about }: Section, columns: Columns, lastBalance: string | undefined): Pick<Table, "stated" | "brought" | "carried"> & { listed: Listed[] } {
  const stated = figuresIn(about);
  const listed: Listed[] = [];
  /** Balances stated by rows of the table. Each page may carry one forward to the next. */
  const rows: { opening: string[]; closing: string[] } = { opening: [], closing: [] };
  let last = lastBalance;
  const sums: Sums = { in: 0, out: 0 };
  for (const block of blocks) {
    let [started, ended] = [false, false];
    for (const line of block.lines) {
      const entry = toEntry(line, block, headings, columns);
      const named = figureOf(entry, last, begins(listed.at(-1)?.entry, entry));
      const figure = named === "total" && !isTotalOf(sums, entry.money) ? null : named;
      last = entry.money.balance ?? last;
      listed.push({ entry, figure, ended: ended && figure === null });
      if (figure === null) {
        started ||= hasMoney(entry);
        addTo(sums, entry.money);
      } else if (figure === "opening" || figure === "closing") {
        rows[figure].push(...Object.values(entry.money));
        // A closing row ends the table on its page, but a statement that lists the newest first opens with one.
        ended = started;
      } else if (figure !== "total") {
        const amount = entry.money[figure] ?? entry.money.amount;
        if (amount) stated[figure].push(amount);
      }
    }
    const quiet = listed.slice(-block.lines.length).filter(({ entry, figure }) => figure === null && entry.date === null && !isWhole(entry)).map(({ entry }) => entry.line);
    const after = figuresIn(quiet);
    for (const kind of KINDS) stated[kind].push(...after[kind]);
  }
  const [brought, carried] = [rows.opening[0] ?? null, rows.closing.at(-1) ?? null];
  return {
    listed, brought, carried,
    stated: { ...stated, opening: distinct([...stated.opening, ...(brought ? [brought] : [])]), closing: distinct([...stated.closing, ...(carried ? [carried] : [])]), moneyIn: distinct(stated.moneyIn), moneyOut: distinct(stated.moneyOut) },
  };
}

/** Whether a line's text starts where a column does. After a date it can run into, that is only known roughly. */
const startsAt = ({ text, shift, line, date }: Entry, starts: readonly number[]) =>
  starts.some((start) => Math.abs((text[0]?.left ?? Number.POSITIVE_INFINITY) - shift - start) <= line.size * (date === null ? 0.6 : 2.5));

/** Keeps the lines that belong to the table. Text does when it starts where a text column does, or where a row's own text does. */
function inTable(listed: readonly Listed[], headings: readonly Heading[]): Listed[] {
  const starts = headings.filter(isText).map(({ left }) => left);
  for (const { entry } of listed) if (entry.text[0] && hasMoney(entry)) starts.push(entry.text[0].left - entry.shift);
  return listed.filter(({ entry, ended }, index) => {
    if (hasMoney(entry)) return !ended || entry.date !== null;
    // A date alone belongs to what is under it.
    const next = listed[index + 1]?.entry;
    const heads = entry.date !== null && entry.text.length === 0 && next?.page === entry.page && isNear(entry.line, next.line);
    return !ended && (heads || startsAt(entry, starts));
  });
}

/** Whether more of the text between two amounts is nearer to the one above it. */
function textIsNearerAbove(lines: readonly Listed[]): boolean {
  let [above, below] = [0, 0];
  for (const [index, { entry }] of lines.entries()) {
    const [before, after] = [lines[index - 1]?.entry, lines[index + 1]?.entry];
    if (hasMoney(entry) || before?.page !== entry.page || after?.page !== entry.page) continue;
    const [up, down] = [entry.line.y - before.line.y, after.line.y - entry.line.y];
    if (up * 1.2 < down) above++;
    else if (down * 1.2 < up) below++;
  }
  return above > below;
}

/**
 * Whether an amount is printed on its description's last line. It can only be
 * told where the date is given once a day: then a dated line often has no
 * amount, and no text comes between a day's last amount and the next date.
 * Failing that, text is nearer to the amount it is printed with.
 */
function amountsComeLast(lines: readonly Listed[]): boolean {
  const transactions = lines.filter(({ entry, figure }) => hasMoney(entry) && figure === null);
  if (transactions.filter(({ entry }) => entry.date === null).length <= transactions.length * 0.1) return false;
  let [last, first] = [0, 0];
  for (const [index, { entry, figure }] of lines.entries()) {
    if (entry.date === null || figure !== null) continue;
    if (!hasMoney(entry) && entry.text.length > 0) last++;
    const above = lines[index - 1];
    if (above?.figure === null && above.entry.date === null && !hasMoney(above.entry)) first++;
  }
  return last === first ? !textIsNearerAbove(lines) : last > first;
}

/** A table as read. `brought` and `carried` are the first and last balances that its own rows state. */
interface Table {
  section: Section;
  columns: Columns;
  rows: Row[];
  stated: StatedAmounts;
  brought: string | null;
  carried: string | null;
}

/** A row for a line that looks like a transaction and can't be read as one. */
const unreadable = (entry: Entry): Row => ({ page: entry.page, date: null, entries: [entry] });

function readSection(section: Section, lastBalance: string | undefined): Table {
  const columns = findColumns(section);
  const { listed, ...table } = listEntries(section, columns, lastBalance);
  const lines = inTable(listed, section.headings);
  const amountsLast = amountsComeLast(lines);
  const rows: Row[] = [];
  let [date, between]: [string, Entry[]] = ["", []];
  let before: { entry: Entry; row: Row } | undefined;
  /** A line with a date of its own begins a transaction. When no amount follows for it, it is counted rather than made part of another. */
  const leftOver = (begun: readonly Entry[], next?: Entry) => rows.push(...begun.filter((entry) => entry.date !== null && entry.text.length > 0 && entry !== next).map(unreadable));
  const finish = () => {
    leftOver(between);
    before?.row.entries.push(...share(before.entry, between, undefined, amountsLast).end.filter((entry) => entry.date === null));
    [before, between] = [undefined, []];
  };
  for (const { entry, figure, ended } of lines) {
    if (figure !== null) {
      date ||= entry.date ?? "";
      // A page can end part-way through a description whose amount comes after the balance brought forward.
      if (!amountsLast) finish();
    } else if (!hasMoney(entry) && !entry.unclear) between.push(entry);
    else if (ended) rows.push(unreadable(entry));
    else {
      // The nearest date above starts this transaction, if the amount has none beside it.
      // One on a line of its own at the foot of another page doesn't.
      const start = entry.date === null ? lastIndex(between, (line) => line.date !== null && (line.text.length > 0 || line.page === entry.page)) : -1;
      const text = start === -1 ? share(before?.entry, between, entry, amountsLast)
        : { end: share(before?.entry, between.slice(0, start), undefined, amountsLast).end, start: between.slice(start) };
      before?.row.entries.push(...text.end.filter((line) => line.date === null));
      leftOver(between, between[start]);
      date = entry.date ?? between[start]?.date ?? date;
      before = { entry, row: { page: entry.page, date: hasMoney(entry) ? date : null, entries: [...text.start.filter((line) => line.date === null || line === between[start]), entry] } };
      rows.push(before.row);
      between = [];
    }
  }
  finish();
  return { section, columns, rows, ...table };
}

// Dates in full

const PERIOD_DATE = String.raw`(?:${DAY}(?:[\s,]*\d{4})?|\d{1,2}/\d{1,2}/\d{4})`;
const PERIOD = new RegExp(String.raw`(${PERIOD_DATE})\s*(?:to|until|and|through|-|\u2013|\u2014)\s*(${PERIOD_DATE})`, "gi");
const FULL_DATE = new RegExp(String.raw`${DAY}[\s,]*\d{4}|\d{1,2}/\d{1,2}/\d{4}`, "gi");
const DAY_MS = 86_400_000;

interface Period {
  from: number;
  to: number;
}

/** A printed date's time, taking `year` when it has none; day first when it is all numbers. */
function timeOf(text: string, year = Number.NaN): number {
  const numbers = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (numbers) return Date.UTC(Number(numbers[3]), Number(numbers[2]) - 1, Number(numbers[1]));
  const month = MONTHS.findIndex((name) => text.toLowerCase().includes(name));
  return Date.UTC(Number(/\d{4}$/.exec(text)?.[0] ?? year), month, Number.parseInt(text, 10));
}

/** The periods these lines name. */
const periodsIn = (lines: readonly string[]): Period[] => lines.flatMap((line) => [...line.matchAll(PERIOD)].map(([, first = "", last = ""]) => {
    const to = timeOf(last);
    const year = new Date(to).getUTCFullYear();
    const from = timeOf(first, year);
    return { from: from <= to ? from : timeOf(first, year - 1), to };
  })).filter(({ from, to }) => to - from >= 0 && to - from <= 366 * DAY_MS);

/** The two months up to each date these lines name, latest first, leaving out when a rate or an offer applies. */
const monthsBefore = (lines: readonly string[]): Period[] => lines.filter((line) => !/\b(?:rates?|offers?)\b/i.test(line)).flatMap((line) => [...line.matchAll(FULL_DATE)].map(([date]) => ({ from: timeOf(date) - 62 * DAY_MS, to: timeOf(date) }))).filter(({ to }) => !Number.isNaN(to)).sort((a, b) => b.to - a.to);

/** Longer than most statements cover, so more likely when a rate or an offer applies. */
const LONG_MS = 100 * DAY_MS;

const NUMERIC_PARTS = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/;
const NAMES_MONTH = new RegExp(MONTHS.join("|"), "i");

/**
 * Whether dates such as 01/02/2026 put the day first: when one in any table or
 * in the statement's period can only be read that way, or when only that way
 * puts them all in the period. Other numbers on the page, such as a sort code,
 * aren't dates.
 */
function dayFirst(dates: readonly string[], lines: readonly string[]): boolean | null {
  const printed = [...dates, ...lines.flatMap((line) => [...line.matchAll(PERIOD)].flatMap(([, first = "", last = ""]) => [first, last]))]
    .flatMap((date) => { const parts = NUMERIC_PARTS.exec(date); return parts ? [{ first: Number(parts[1]), second: Number(parts[2]), year: Number((parts[3] ?? "").padStart(4, "20")) }] : []; });
  const possible = (day: boolean) => printed.every(({ first, second }) => (day ? second : first) <= 12 && (day ? first : second) <= 31);
  if (possible(true) !== possible(false)) return possible(true);
  // A period in numbers can be read both ways too.
  const written = lines.filter((line) => NAMES_MONTH.test(line));
  const named = periodsIn(written);
  const periods = named.length > 0 ? named : monthsBefore(written);
  const inside = (day: boolean) => periods.some(({ from, to }) => printed.every(({ first, second, year }) => {
    const time = Date.UTC(year, (day ? second : first) - 1, day ? first : second);
    return time >= from && time <= to;
  }));
  return printed.length === 0 || !possible(true) || inside(true) === inside(false) ? null : inside(true);
}

/**
 * Gives a date such as "25 Sep" the year that puts it in the statement's period,
 * and writes one such as 01/02/2026 the way that has only one meaning. A period
 * over the table itself counts first, then one over any table, then one anywhere,
 * and then a lone date, the latest. A long one elsewhere says nothing, since it
 * is when a rate applies. A date none settles stays as it is, and the year is
 * unclear when others would do as well.
 */
function dateWriter(day: boolean | null, dates: readonly string[], over: readonly string[], all: readonly string[]): { unclearYear: boolean; inFull: (date: string) => string } {
  const bare = [...new Set(dates)].filter((date) => IS_DAY.test(date));
  const yearIn = (date: string, { from, to }: Period) => {
    const years = [new Date(from).getUTCFullYear(), new Date(to).getUTCFullYear()];
    // A few banks print a day just outside the period, but one inside it comes first.
    return [0, 7].flatMap((days) => years.filter((year) => timeOf(date, year) >= from - days * DAY_MS && timeOf(date, year) <= to + days * DAY_MS))[0];
  };
  const covered = (period: Period) => bare.filter((date) => yearIn(date, period) !== undefined).length;
  const isShort = ({ from, to }: Period) => to - from <= LONG_MS;
  const bestOf = (periods: readonly Period[]) => {
    const counted = periods.map((period) => ({ period, count: covered(period) })).sort((a, b) => b.count - a.count);
    return counted.filter(({ count }) => count > 0 && count === counted[0]?.count).map(({ period }) => period);
  };
  const printed = bare.length > 0 ? [periodsIn(over).filter(isShort), periodsIn(over), periodsIn(all).filter(isShort), monthsBefore(all)].map(bestOf) : [];
  const chosen = printed.findIndex((periods) => periods.length > 0);
  const [best, ...others] = printed[chosen] ?? [];
  const unclearYear = best !== undefined && chosen > 1 && others.some((other) => bare.some((date) => yearIn(date, other) !== yearIn(date, best)));
  const inFull = (date: string) => {
    const [numeric, first = "", second = "", written = ""] = NUMERIC_PARTS.exec(date) ?? [];
    if (numeric && day !== null) return [written.padStart(4, "20"), day ? second : first, day ? first : second].map((part) => part.padStart(2, "0")).join("-");
    const year = best && IS_DAY.test(date) ? yearIn(date, best) : undefined;
    return year === undefined ? date : `${date} ${year}`;
  };
  return { unclearYear, inFull };
}

// The result

const quote = (cell: string) => `"${cell.replaceAll('"', '""')}"`;

const WITH_DATES = new RegExp(String.raw`${PERIOD_DATE}|${NUMERIC_DATE}|\b${MONTH}\b(?:[\s,]*\d{4}\b)?`, "gi");
export const keyOf = (title: string) => title.toLowerCase().replace(WITH_DATES, " ").replace(/[^\p{L}\d]+/gu, " ").trim();

/** A place in a list, such as "1 of 2", or "Account 1" and no more. */
const PLACE = /\b\d{1,3} of \d{1,3}\b|(?<=^(?:(?:account|section|part|table) )?)\d{1,2}$/g;
/** A title or detail as it tells tables apart. A place says no more than their order does. */
const nameIn = (text: string) => keyOf(text).replace(PLACE, "").replace(/ +/g, " ").trim();

function toTable({ section, rows, stated }: Table, { unclearYear, inFull }: ReturnType<typeof dateWriter>): PdfTable {
  const { headings } = section;
  const texts = headings.filter(isText);
  const headingOf = ({ left }: Phrase, { shift, line }: Entry) => findLast(texts, (heading) => heading.left <= left - shift + line.size * 0.6) ?? texts[0];
  const cells = ({ date, entries }: Row) => headings.map((heading) => {
    const { role } = heading;
    if (role === "date") return inFull(date ?? "");
    if (isMoneyRole(role)) return entries.find(hasMoney)?.money[role] ?? "";
    return wordsOf(entries.flatMap((entry) => entry.text.filter((phrase) => headingOf(phrase, entry) === heading)));
  });
  return {
    title: section.title,
    key: nameIn(section.title),
    csv: [columnNames(headings), ...rows.map(cells)].map((row) => row.map(quote).join(",")).join("\n"),
    pages: [section.blocks[0]?.page ?? 1, ...rows.map(({ page }) => page)],
    stated,
    unclearYear,
  };
}

/** An amount in its smallest units, for comparing amounts printed the same way. */
const units = (text: string | undefined) => (text === undefined ? Number.NaN : Number(text.replace(/\D/g, "")) * (/[-\u2212\u2013(]|DR/.test(text) ? -1 : 1));

const moneyOf = (row: Row | undefined) => row?.entries.find(hasMoney)?.money ?? {};
const balanceOf = (row: Row | undefined) => units(moneyOf(row).balance);
const changeIn = ({ amount, moneyIn, moneyOut }: Entry["money"]) => units(amount ?? moneyIn ?? (moneyOut === undefined ? undefined : `-${moneyOut.replace(/^\D+/, "")}`));
const changeOf = (row: Row | undefined) => changeIn(moneyOf(row));

/** Whether two parts of a table are listed newest first, going by their balances, or else by the dates where they meet. Null when neither says. */
function newestFirst(before: readonly Row[], after: readonly Row[]): boolean | null {
  let [up, down] = [0, 0];
  for (const rows of [before, after]) {
    for (const [index, row] of rows.entries()) {
      const next = rows[index + 1];
      if (balanceOf(row) + changeOf(next) === balanceOf(next)) up++;
      if (balanceOf(row) - changeOf(row) === balanceOf(next)) down++;
    }
  }
  if (up !== down) return down > up;
  const timeIn = (row: Row | undefined) => (row?.date && (NAMES_MONTH.test(row.date) || /^\d+\/\d+\/\d{4}$/.test(row.date)) ? timeOf(row.date, 2000) : Number.NaN);
  const gap = timeIn(after[0]) - timeIn(before.at(-1));
  // Without years, December and January are far apart.
  return gap === 0 || !(Math.abs(gap) < 180 * DAY_MS) ? null : gap < 0;
}

/**
 * Whether the balance goes straight on from one part of a table to the next:
 * from the last one printed, or carried forward, to the first after it. Newest
 * first, only rows that both have one can say. Starting from nothing says
 * nothing, since that is where a new account starts, unless only the first part
 * has an opening balance.
 */
function balanceGoesOn(before: Table, after: Table): boolean {
  const [last, first] = [before.rows.at(-1), after.rows[0]];
  const newest = newestFirst(before.rows, after.rows);
  const opened = before.stated.opening.length > 0 && after.stated.opening.length === 0;
  if (!opened && newest !== true && balanceOf(first) - changeOf(first) === 0) return false;
  if (newest !== false && (opened || balanceOf(first) !== 0) && balanceOf(last) - changeOf(last) === balanceOf(first)) return true;
  if (newest === true) return false;
  const from = lastIndex(before.rows, (row) => moneyOf(row).balance !== undefined);
  const to = after.rows.findIndex((row) => moneyOf(row).balance !== undefined);
  const start = units(before.carried ?? moneyOf(before.rows[from]).balance);
  const between = [...(before.carried === null ? before.rows.slice(from + 1) : []), ...(after.brought === null ? after.rows.slice(0, to + 1) : [])];
  return (opened || start !== 0) && start + between.reduce((sum, row) => sum + changeOf(row), 0) === units(after.brought ?? moneyOf(after.rows[to]).balance);
}

/** A row for a page after a table's start that is mostly a picture, where more of the table could be. */
function pictureRow(page: number, { section }: Table): Row {
  const text = [{ text: "This page is a picture", left: section.headings.find(isText)?.left ?? 0, right: 0 }];
  return { page, date: null, entries: [{ page, shift: 0, line: { y: 0, size: 0, phrases: [] }, date: null, text, unclear: true, money: {} }] };
}

const startsWithPeriod = ({ phrases }: Line) => wordsOf(phrases).slice(0, LONGEST_PHRASE).search(PERIOD) === 0;

/** How far to one side of the others a page may be printed. */
const FARTHEST = 60;

/** The lines of a page without a table's headings that look like its transactions. When the page is far to one side of the others, the amounts have to end where a column does. */
function straysOf(page: number, lines: readonly Line[], { section: { headings }, columns }: Table): Entry[] {
  const starts = headings.filter(isText).map(({ left }) => left);
  const amounts = lines.filter((line) => (line.phrases.some(isMoney) || STARTS_WITH_DATE.test(wordsOf(line.phrases).slice(0, LONGEST_PHRASE))) && !startsWithPeriod(line));
  const inColumn = ({ line, shift }: Entry) => Math.abs(shift) <= line.size * 2 || line.phrases.some((phrase) => isMoney(phrase) && columns.edges.some((edge) => Math.abs(phrase.right - shift - edge) <= line.size * 0.6));
  const straysAt = (shift: number) => amounts.map((line) => toEntry(line, { page, shift }, headings, columns))
    .filter((entry, index, all) => (figureOf(entry, undefined, begins(all[index - 1], entry)) === null || isWhole(entry)) && inColumn(entry) && (entry.date === null ? hasMoney(entry) && startsAt(entry, starts) : hasMoney(entry) || entry.unclear));
  const shifts = new Set([0, ...amounts.flatMap(({ phrases: [first] }) => starts.map((start) => Math.ceil((first?.left ?? 0) - start)).filter((shift) => Math.abs(shift) <= FARTHEST))]);
  return [...shifts].map(straysAt).reduce((most, found) => (found.length > most.length ? found : most), []);
}

/** Counts what looks like part of a table where there are no headings for it, or a picture instead. */
function countStrays(read: readonly Table[], loose: readonly { page: number; lines: Line[] }[], pictures: readonly number[]): void {
  const pages = new Set(read.flatMap(({ section }) => section.blocks.map(({ page }) => page)));
  /** The table that a page could be part of: the last to begin before it, or else the first. */
  const tableOn = (page: number) => findLast(read, ({ section }) => (section.blocks[0]?.page ?? 0) < page) ?? read[0];
  for (const { page, lines } of loose) {
    const table = tableOn(page);
    table?.rows.push(...straysOf(page, lines, table).map(unreadable));
  }
  for (const [index, table] of read.entries()) {
    const { section: { blocks }, stated } = table;
    const [first, last] = [blocks[0]?.page ?? 0, blocks.at(-1)?.page ?? 0];
    const [previous, next] = [read[index - 1]?.section.blocks.at(-1)?.page ?? 0, read[index + 1]?.section.blocks[0]?.page ?? Number.POSITIVE_INFINITY];
    // One beside a table may be part of it, unless a balance is printed for that end. It can also be a cover or an advertisement.
    const mayHide = (page: number) => (page < first ? page > previous && stated.opening.length === 0 : page < last || (page < next && stated.closing.length === 0));
    table.rows.push(...pictures.filter((page) => !pages.has(page) && mayHide(page)).map((page) => pictureRow(page, table)));
  }
}

/**
 * The titles to choose tables by. Several with one title are told apart by what
 * is printed under it, after a "/", or failing that by their order, after a "#".
 * No title's key has either, so no two tables have the same one.
 */
function named(tables: readonly PdfTable[], details: readonly string[]): PdfTable[] {
  const alike = (keys: readonly string[], key: string | undefined) => keys.filter((other) => other === key).length > 1;
  const titles = tables.map(({ key }) => key);
  const full = tables.map(({ key }, index) => {
    const detail = nameIn(details[index] ?? "");
    return detail ? `${key} / ${detail}`.trim() : key;
  });
  return tables.map((table, index) => {
    if (table.key !== "" && !alike(titles, table.key)) return table;
    const key = full[index] ?? "";
    if (key !== table.key && !alike(full, key)) return { ...table, key, title: `${table.title} ${details[index]}`.trim() };
    return tables.length === 1 ? table : { ...table, key: `${table.key} #${index + 1}`.trim(), title: `${table.title || "Table"} (${index + 1})` };
  });
}

/** Reads every table of transactions in a statement, in order, given the text on each of its pages. `pictures` are the numbers of those that are mostly an image. */
export function readPdfTables(pages: readonly (readonly PdfText[])[], pictures: readonly number[] = []): PdfTable[] {
  const lines = pages.map(toLines);
  const { sections, loose } = findSections(lines);
  if (sections.length === 0) throw new StatementError("No table of transactions was found in this PDF.");
  const read: Table[] = [];
  for (const section of sections) {
    const before = read.at(-1);
    const table = readSection(section, section.mayCarryOn ? findLast(before?.rows ?? [], (row) => moneyOf(row).balance !== undefined)?.entries.find(hasMoney)?.money.balance : undefined);
    if (!before || !section.mayCarryOn || !balanceGoesOn(before, table)) read.push(table);
    else {
      before.section.blocks.push(...section.blocks);
      before.section.about.push(...section.about);
      // Until it prints one of its own, the day is still the one it was.
      const day = findLast(before.rows, ({ date }) => Boolean(date))?.date ?? "";
      for (const row of table.rows) {
        if (row.date) break;
        if (row.date === "") row.date = day;
      }
      before.rows.push(...table.rows);
      for (const kind of ["opening", "moneyIn", "moneyOut"] as const) before.stated[kind].push(...table.stated[kind]);
      if (table.stated.closing.length > 0) before.stated.closing = table.stated.closing;
      before.carried = table.carried;
    }
  }
  countStrays(read, loose, pictures);
  const texts = (some: readonly Line[]) => some.map(({ phrases }) => wordsOf(phrases).slice(0, 1000));
  const datesOf = ({ rows }: Table) => rows.flatMap(({ date }) => date ?? []);
  const [above, all] = [texts(sections.flatMap(({ about }) => about)), texts(lines.flat())];
  const day = dayFirst(read.flatMap(datesOf), all);
  const tables = read.map((table) => toTable(table, dateWriter(day, datesOf(table), [...texts(table.section.about), ...above], all)));
  return named(tables, read.map(({ section }) => section.detail));
}
