/** What the import screen shows before anything is saved. */

import type { StatementFile, StatementSet } from "./files";
import { isByOrder, type OpenedFiles } from "./pdf";
import { differentTitles } from "./pdf-titles";
import { type ImportPlan, otherAccount, planImport, type StoredRow } from "./plan";
import type { ReadRow, StatementReading } from "./read";
import type { StatementPreview } from "./shared/statement";
import { checkStated } from "./stated";
import { formatAmount, formatBalance } from "./values";

const SAMPLE_SIZE = 5;
const EXAMPLES = 3;
const PLACES_SHOWN = 5;

/** The first few rows, with one going the other way when there is one, to show both signs. */
function bothWays(all: readonly ReadRow[]): ReadRow[] {
  const rows = all.slice(0, SAMPLE_SIZE);
  const firstOut = (rows[0]?.transaction.amount ?? 0) < 0;
  if (rows.length === SAMPLE_SIZE && rows.every(({ transaction }) => transaction.amount < 0 === firstOut)) {
    const other = all.find(({ transaction }) => transaction.amount < 0 !== firstOut);
    if (other) rows.splice(-1, 1, other);
  }
  return rows;
}

function sample(reading: StatementReading, fresh: readonly ReadRow[]): StatementPreview["sample"] {
  const { balance, transactions } = reading;
  let rows = bothWays(fresh.length > 0 ? fresh : transactions);
  if (balance.status === "wrong") {
    const inFile = transactions.filter(({ file }) => file === balance.first.file);
    const start = inFile.findIndex(({ line }) => line === balance.first.line) - Math.floor(SAMPLE_SIZE / 2);
    rows = inFile.slice(Math.max(0, start), Math.max(0, start) + SAMPLE_SIZE);
  }
  return rows.map(({ transaction }) => ({
    day: transaction.day,
    time: transaction.time?.slice(0, 5) ?? null,
    description: transaction.party ?? transaction.description,
    amount: formatAmount(transaction.amount, transaction.currency),
  }));
}

/** Where a row is in its file: a line, or a PDF's page. */
function placeOf(files: readonly StatementFile[], { file, line }: { file: number; line: number }): string {
  const page = files[file]?.pdf?.pages[line - 1];
  const place = page === undefined ? `line ${line}` : `page ${page}`;
  return files.length > 1 ? `${files[file]?.name} ${place}` : place;
}

function rejections(rejected: StatementReading["rejected"], files: readonly StatementFile[]): StatementPreview["rejected"] {
  const reasons = new Map<string, { count: number; places: Set<string> }>();
  for (const { reason, ...row } of rejected) {
    const found = reasons.get(reason) ?? { count: 0, places: new Set() };
    reasons.set(reason, found);
    found.count++;
    if (found.places.size < PLACES_SHOWN) found.places.add(placeOf(files, row));
  }
  return { count: rejected.length, reasons: [...reasons].map(([reason, { count, places }]) => ({ reason, count, places: [...places] })) };
}

function describePdfs(files: readonly StatementFile[], reading: StatementReading, { table, tables }: Pick<OpenedFiles, "table" | "tables">, saved: string | undefined): StatementPreview["pdf"] {
  const titles = files.flatMap(({ pdf }) => (pdf ? [pdf.title] : []));
  const [title] = titles;
  if (title === undefined) return null;
  const checks = reading.questions.length > 0 ? [] : files.flatMap(({ name, pdf }, file) => pdf ? [{ name, ...checkStated(reading, file, pdf.stated) }] : []);
  const currency = reading.settled[0]?.transaction.currency ?? reading.layout.currency ?? "GBP";
  return {
    table,
    tables,
    differences: checks.flatMap(({ name, differences, balancesAgree }) => differences.map(({ figure, says, read }) =>
      ({ file: files.length > 1 ? name : null, figure, says: formatBalance(says, currency), read: formatBalance(read, currency), balancesAgree }))),
    unconfirmed: checks.filter(({ confirmed, differences }) => !confirmed && differences.length === 0).map(({ name }) => name),
    unclearYear: files.flatMap(({ name, pdf }) => (pdf?.unclearYear ? [name] : [])),
    differentTitles: differentTitles(titles),
    otherTable: saved === undefined || (saved === table && !isByOrder(table)) ? null : { saved: tables.find(({ key }) => key === saved)?.title ?? saved, read: title },
  };
}

function totals(transactions: readonly ReadRow[]): StatementPreview["totals"] {
  const sums = new Map<string, { out: number; in: number }>();
  for (const { transaction: { amount, currency } } of transactions) {
    const sum = sums.get(currency) ?? { out: 0, in: 0 };
    sum[amount < 0 ? "out" : "in"] += Math.abs(amount);
    sums.set(currency, sum);
  }
  return [...sums].map(([currency, sum]) => ({ out: formatBalance(sum.out, currency), in: formatBalance(sum.in, currency) }));
}

/** `account` is the `source_account` its transactions are stored under, and `saved` the key of the PDF table it was last read from. */
export function describeStatement(
  set: StatementSet & Pick<OpenedFiles, "table" | "tables"> & { reading: StatementReading },
  rows: readonly StoredRow[],
  account: string | null,
  timeZone: string,
  saved?: string,
): Omit<StatementPreview, "columnsChanged" | "columnsMatch"> {
  const { reading } = set;
  const plan: ImportPlan = planImport(rows.filter((row) => row.source_account === account), reading, timeZone);
  const days = reading.transactions.map(({ transaction }) => transaction.day).sort();
  const { balance } = reading;
  return {
    layout: reading.layout,
    examples: Object.fromEntries(reading.table.columns.map((name) => [
      name,
      reading.table.rows.map(({ record }) => (record[name] ?? "").trim()).filter(Boolean).slice(0, EXAMPLES),
    ])),
    files: { used: set.used.length, empty: set.empty, unusable: set.unusable },
    missing: reading.missing,
    questions: reading.questions,
    currencyInFile: reading.currencyInFile,
    datesNeedOrder: reading.datesNeedOrder,
    skippedLines: reading.table.linesAbove + reading.table.linesBelow,
    transactions: reading.transactions.length,
    repeated: reading.repeated,
    totals: totals(reading.transactions),
    gaps: reading.gaps,
    from: days[0] ?? null,
    to: days.at(-1) ?? null,
    sample: sample(reading, plan.fresh),
    balance: balance.status === "wrong" ? { ...balance, first: { ...balance.first, place: placeOf(set.used, balance.first) } } : { status: balance.status },
    pending: reading.pending,
    declined: reading.declined,
    rejected: rejections(reading.rejected, set.used),
    added: plan.add.length,
    alreadyImported: plan.alreadyImported,
    corrected: plan.correct.length,
    unreadable: plan.unreadable,
    lookalikes: plan.lookalikes + reading.lookalikes,
    otherAccount: otherAccount(rows, account, reading.transactions),
    pdf: describePdfs(set.used, reading, set, saved),
  };
}
