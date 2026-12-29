/** Works out what importing a statement would add, leave and correct. The preview and the import share it. */

import { countLookalikes, matchTransactions, sourceIds, type Stored } from "./match";
import { CARD_PAYMENT, hasColumns, type ReadRow, readRow, type StatementReading, type StatementTransaction, unquoted } from "./read";
import type { StatementLayout } from "./shared/statement";
import { formatAmount, statementTimestamp } from "./values";

export interface StoredRow {
  id: number;
  source_id: string;
  source_account: string;
  type: string;
  timestamp: string;
  title: string;
  content: string;
  location_name: string | null;
  tags: string;
  raw_data: string;
}

/** Every stored transaction, for one account or all of them. Bank rows are a small, indexed part of `events`. */
export const STORED_ROWS_SQL = `SELECT id, source_id, source_account, type, timestamp, title, content, location_name, tags, raw_data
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
  location_name: string | null;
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
  /** New transactions that may be stored ones, by `countLookalikes`. */
  lookalikes: number;
}

/** The first that fits, so the broadest words come last. */
const CATEGORY_TYPES: [RegExp, string][] = [
  [/grocer|supermarket/, "transaction:groceries"],
  [/eating|restaurant|dining|food|caf[eé]|coffee/, "transaction:food"],
  [/transport|travel|fuel|parking/, "transaction:transport"],
  [/entertain|leisure/, "transaction:entertainment"],
  [/shopping|retail/, "transaction:shopping"],
  [/\bbills?\b|utilit/, "transaction:bills"],
  [/\bcash\b|\batm\b/, "transaction:cash"],
  [/health|medical|dental|dentist|doctor|hospital/, "transaction:health"],
  [/purchase|\b(?:stores?|shops?)\b/, "transaction:shopping"],
];

/**
 * What money in is, going by its own row. Only a card, or another account that
 * is owed, has payments and refunds: a payment is called one, and a refund has
 * the address or category of a purchase. Anything else, such as a goodwill
 * credit, stays a credit: the file doesn't say.
 */
function creditType({ description, party, category, place }: StatementTransaction, { negativeIs, balanceOwed }: StatementLayout): string {
  if (negativeIs !== "in" && !balanceOwed) return "transaction:credit";
  if (CARD_PAYMENT.test(party ?? description)) return "transaction:payment";
  if (place) return "transaction:refund";
  if (/\b(?:payments?|autopay|direct debit)\b/i.test([description, party, category].join(" "))) return "transaction:payment";
  return category ? "transaction:refund" : "transaction:credit";
}

function eventType(transaction: StatementTransaction, layout: StatementLayout): string {
  if (transaction.amount > 0) return creditType(transaction, layout);
  const category = transaction.category?.toLowerCase() ?? "";
  return CATEGORY_TYPES.find(([words]) => words.test(category))?.[1] ?? "transaction";
}

export function buildEvent(row: Record<string, string>, transaction: StatementTransaction, layout: StatementLayout, timeZone: string): BankEvent {
  const type = eventType(transaction, layout);
  const amount = formatAmount(transaction.amount, transaction.currency);
  const { party, description, notes, category, place } = transaction;
  const title = type === "transaction:refund" && !/refund/i.test(party ?? description) ? `${amount} refund from ${party ?? description}`
    : party ? `${amount} ${transaction.amount < 0 ? "to" : "from"} ${party}` : `${amount} - ${description}`;
  const details = [party && description !== party ? description : null, notes, category, place].filter((detail) => detail !== null);
  return {
    type,
    timestamp: statementTimestamp(transaction, timeZone),
    title,
    content: details.join(" — ") || title,
    location_name: place,
    tags: JSON.stringify(transaction.category ? [transaction.category] : []),
    raw_data: JSON.stringify({ row, transaction } satisfies RawTransaction),
  };
}

function changed(before: StoredRow, after: BankEvent): boolean {
  return (["type", "timestamp", "title", "content", "location_name", "tags", "raw_data"] as const).some((field) => before[field] !== after[field]);
}

/** A stored row as it was last read. Its ID may have been stored with the quotes some exports put round it. */
function lastRead({ raw_data }: StoredRow): StatementTransaction {
  const { transaction } = JSON.parse(raw_data) as RawTransaction;
  return { ...transaction, id: transaction.id && unquoted(transaction.id) };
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
    if (!hasColumns(raw.row, reading.layout)) return { eventId: row.id, transaction: lastRead(row) };
    const again = readRow(raw.row, reading.layout);
    if (again.kind !== "done") {
      unreadable++;
      return { eventId: row.id, transaction: lastRead(row) };
    }
    const event = buildEvent(raw.row, again.transaction, reading.layout, timeZone);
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
      ...buildEvent(row.record, row.transaction, reading.layout, timeZone),
    })),
    correct,
    alreadyImported: reading.transactions.length - fresh.length,
    unreadable,
    lookalikes: countLookalikes(incoming, stored, matches),
  };
}

/** How many of the transactions an account already has, out of those on days it covers. */
function countKnown(rows: readonly StoredRow[], transactions: readonly ReadRow[]): { known: number; shared: number } {
  const stored = rows.map((row): Stored => ({ eventId: row.id, transaction: lastRead(row) }));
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
