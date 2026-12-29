/** Works out what importing a statement would add, leave and correct. The preview and the import share it. */

import { countLookalikes, matchTransactions, sourceIds, type Stored } from "./match";
import { hasColumns, type ReadRow, readRow, type StatementReading, type StatementTransaction } from "./read";
import { formatAmount, statementTimestamp } from "./values";

export interface StoredRow {
  id: number;
  source_id: string;
  source_account: string;
  type: string;
  timestamp: string;
  title: string;
  content: string;
  tags: string;
  raw_data: string;
}

/** Every stored transaction, for one account or all of them. Bank rows are a small, indexed part of `events`. */
export const STORED_ROWS_SQL = `SELECT id, source_id, source_account, type, timestamp, title, content, tags, raw_data
  FROM events WHERE source = 'bank'`;

/** `row` is the statement's own cells and is never changed; `transaction` is how they were last read. */
interface RawTransaction {
  row: Record<string, string>;
  transaction: StatementTransaction;
}

export interface BankEvent {
  type: string;
  timestamp: string;
  title: string;
  content: string;
  tags: string;
  raw_data: string;
}

export interface ImportPlan {
  /** The file's transactions the account doesn't have yet. */
  fresh: ReadRow[];
  add: (BankEvent & { sourceId: string })[];
  correct: (BankEvent & { id: number })[];
  alreadyImported: number;
  /** Stored rows the layout can't read, or now reads as unfinished, left as they are. */
  unreadable: number;
  /** New transactions that may be stored ones under another description; 0 unless there are enough to suspect it. */
  lookalikes: number;
}

const CATEGORY_TYPES: [RegExp, string][] = [
  [/grocer|supermarket/, "transaction:groceries"],
  [/eating|restaurant|dining|food|caf[eé]|coffee/, "transaction:food"],
  [/transport|travel|fuel|parking/, "transaction:transport"],
  [/entertain|leisure/, "transaction:entertainment"],
  [/shopping|retail/, "transaction:shopping"],
  [/\bbills?\b|utilit/, "transaction:bills"],
  [/\bcash\b|\batm\b/, "transaction:cash"],
];

function eventType(transaction: StatementTransaction): string {
  if (transaction.amount > 0) return "transaction:credit";
  const category = transaction.category?.toLowerCase() ?? "";
  return CATEGORY_TYPES.find(([words]) => words.test(category))?.[1] ?? "transaction";
}

function buildEvent(row: Record<string, string>, transaction: StatementTransaction, timeZone: string): BankEvent {
  const amount = formatAmount(transaction.amount, transaction.currency);
  const title = transaction.party
    ? `${amount} ${transaction.amount < 0 ? "to" : "from"} ${transaction.party}`
    : `${amount} - ${transaction.description}`;
  const details = [transaction.party && transaction.description !== transaction.party ? transaction.description : null, transaction.notes, transaction.category]
    .filter((detail) => detail !== null);
  return {
    type: eventType(transaction),
    timestamp: statementTimestamp(transaction, timeZone),
    title,
    content: details.join(" — ") || title,
    tags: JSON.stringify(transaction.category ? [transaction.category] : []),
    raw_data: JSON.stringify({ row, transaction } satisfies RawTransaction),
  };
}

function changed(before: StoredRow, after: BankEvent): boolean {
  return (["type", "timestamp", "title", "content", "tags", "raw_data"] as const).some((field) => before[field] !== after[field]);
}

/** An account's stored rows as the bank gave them. */
export function storedCells(rows: readonly StoredRow[], account: string | null): Record<string, string>[] {
  return rows.filter((row) => row.source_account === account).map((row) => (JSON.parse(row.raw_data) as RawTransaction).row);
}

/**
 * Reads the account's stored rows again with the file's layout before matching,
 * so rows imported with the wrong columns are recognised and corrected in place.
 */
export function planImport(rows: readonly StoredRow[], reading: Pick<StatementReading, "layout" | "transactions">, timeZone: string): ImportPlan {
  const correct: ImportPlan["correct"] = [];
  let unreadable = 0;
  const stored = rows.map((row): Stored => {
    const raw = JSON.parse(row.raw_data) as RawTransaction;
    if (!hasColumns(raw.row, reading.layout)) return { eventId: row.id, transaction: raw.transaction };
    const again = readRow(raw.row, reading.layout);
    if (again.kind !== "done") {
      unreadable++;
      return { eventId: row.id, transaction: raw.transaction };
    }
    const event = buildEvent(raw.row, again.transaction, timeZone);
    const { day, time, offset } = raw.transaction;
    // A time without an offset was placed in the host's zone at the time, which may have changed since.
    if (again.transaction.day === day && again.transaction.time === time && again.transaction.offset === offset) event.timestamp = row.timestamp;
    if (changed(row, event)) correct.push({ id: row.id, ...event });
    return { eventId: row.id, transaction: again.transaction };
  });

  const incoming = reading.transactions.map((row) => row.transaction);
  const matches = matchTransactions(incoming, stored);
  const { eventIds, idsTrusted } = matches;
  const newSourceId = sourceIds(new Set(rows.map((row) => row.source_id)), idsTrusted);
  const fresh = reading.transactions.filter((_, index) => eventIds[index] === null);
  return {
    fresh,
    add: fresh.map((row) => ({
      sourceId: newSourceId(row.transaction),
      ...buildEvent(row.record, row.transaction, timeZone),
    })),
    correct,
    alreadyImported: reading.transactions.length - fresh.length,
    unreadable,
    lookalikes: countLookalikes(incoming, stored, matches),
  };
}

/** How many of the transactions an account already has, out of those on days it covers. */
function countKnown(rows: readonly StoredRow[], transactions: readonly ReadRow[]): { known: number; shared: number } {
  const stored = rows.map((row): Stored => ({ eventId: row.id, transaction: (JSON.parse(row.raw_data) as RawTransaction).transaction }));
  const days = stored.map((item) => item.transaction.day).sort();
  const incoming = transactions.map((row) => row.transaction);
  return {
    known: matchTransactions(incoming, stored).eventIds.filter((id) => id !== null).length,
    shared: incoming.filter(({ day }) => day >= (days[0] ?? "") && day <= (days.at(-1) ?? "")).length,
  };
}

/**
 * Another account that already has most of these transactions, which suggests
 * the wrong account was chosen. Only days both cover count: a long history can
 * overlap what the other account has by a few weeks. A couple of matches in a
 * larger set are coincidence.
 */
export function otherAccount(rows: readonly StoredRow[], account: string | null, transactions: readonly ReadRow[]): string | null {
  for (const other of new Set(rows.map((row) => row.source_account))) {
    if (other === account) continue;
    const { known, shared } = countKnown(rows.filter((row) => row.source_account === other), transactions);
    if (known > shared / 2 && (known >= 3 || known === transactions.length)) return other;
  }
  return null;
}
