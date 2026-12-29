/** What the import screen shows before anything is saved. */

import type { StatementSet } from "./files";
import { type ImportPlan, otherAccount, planImport, type StoredRow } from "./plan";
import type { ReadRow, StatementReading } from "./read";
import type { StatementPreview } from "./shared/statement";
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
  return rows.map(({ line, transaction }) => ({
    line,
    day: transaction.day,
    time: transaction.time?.slice(0, 5) ?? null,
    description: transaction.party ?? transaction.description,
    amount: formatAmount(transaction.amount, transaction.currency),
  }));
}

function rejections(rejected: StatementReading["rejected"], names: readonly string[]): StatementPreview["rejected"] {
  const byReason = new Map<string, string[]>();
  for (const { file, line, reason } of rejected) {
    const place = names.length > 1 ? `${names[file]} line ${line}` : `line ${line}`;
    const places = byReason.get(reason);
    if (places) places.push(place);
    else byReason.set(reason, [place]);
  }
  return {
    count: rejected.length,
    reasons: [...byReason].map(([reason, places]) => ({ reason, count: places.length, places: places.slice(0, PLACES_SHOWN) })),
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

/** `account` is the `source_account` its transactions are stored under. */
export function describeStatement(
  set: StatementSet & { reading: StatementReading },
  rows: readonly StoredRow[],
  account: string | null,
  timeZone: string,
): Omit<StatementPreview, "columnsChanged" | "columnsMatch"> {
  const { reading } = set;
  const names = set.used.map((file) => file.name);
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
    balance: balance.status === "wrong" ? { ...balance, first: { ...balance.first, file: names.length > 1 ? names[balance.first.file] ?? null : null } } : { status: balance.status },
    pending: reading.pending,
    declined: reading.declined,
    rejected: rejections(reading.rejected, names),
    added: plan.add.length,
    alreadyImported: plan.alreadyImported,
    corrected: plan.correct.length,
    unreadable: plan.unreadable,
    lookalikes: plan.lookalikes + reading.lookalikes,
    otherAccount: otherAccount(rows, account, reading.transactions),
  };
}
