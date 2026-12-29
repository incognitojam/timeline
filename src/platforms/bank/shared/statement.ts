/** More than anyone's history needs. The shortest rows take about a second a megabyte to read, and the API waits meanwhile. */
export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;

/** What a column of a bank statement can hold. */
export const COLUMN_ROLES = [
  "date", "time", "description", "party", "amount", "moneyOut", "moneyIn", "balance",
  "currency", "id", "category", "notes", "status",
] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];

export const COLUMN_ROLE_LABELS: Record<ColumnRole, string> = {
  date: "Date",
  time: "Time",
  description: "Description",
  party: "Paid to or from",
  amount: "Amount",
  moneyOut: "Money out",
  moneyIn: "Money in",
  balance: "Balance",
  currency: "Currency",
  id: "Transaction ID",
  category: "Category",
  notes: "Notes",
  status: "Status",
};

export type RowStatus = "done" | "pending" | "declined";

/**
 * How to read one account's statements. Reading a row depends only on the row
 * and this, so a stored row can be read again after a correction. Null means
 * undecided: no row so far reads differently either way. The reader works it
 * out from the first that does, or asks.
 */
export interface StatementLayout {
  /** Every column's name in file order; "Column 1" and so on when the file has no header. */
  columns: string[];
  /** Whether the file names its columns. */
  header: boolean;
  roles: Partial<Record<ColumnRole, string>>;
  /** For dates such as 01/02/2026. Stays null for a file whose dates need no order. */
  dateOrder: "dmy" | "mdy" | null;
  /** Some row has a time other than midnight, so a midnight is a time too. Many banks write 00:00 for a date alone. */
  hasTimes: boolean | null;
  decimal: "." | "," | null;
  /** What a negative number means in a single amount column. */
  negativeIs: "out" | "in" | null;
  /** Only money in carries a plus sign, and the rest is unsigned spending. */
  plusIsIn: boolean | null;
  /** The money-out column writes its amounts as negative numbers. */
  moneyOutNegative: boolean | null;
  /** The balance is what the owner owes, so it rises when money goes out. */
  balanceOwed: boolean | null;
  /** The account's currency, for a file with no currency column. */
  currency: string | null;
  /** What each status in the status column means. */
  statuses: Record<string, RowStatus>;
}

/**
 * Stored with an account's inbox source in app-state.db. The layouts say how
 * every stored row was read: each import saves what it settles, so no stored
 * row depends on a field that is still null.
 */
export interface StatementSettings {
  layout: StatementLayout;
  /** The layouts for any other columns the account's files have had. */
  others?: StatementLayout[];
  /** SHA-256 of the last file the owner previewed and chose to import. */
  reviewedFile?: string;
  /** How many stored transactions the owner was told that file would correct. */
  corrects?: number;
}

/** A choice only the owner can make. Each option carries the layout it leads to. */
export interface StatementQuestion {
  id: string;
  text: string;
  options: { label: string; detail?: string; layout: StatementLayout }[];
}

export interface BalanceBreak {
  /** The file's name, when several are read together. */
  file: string | null;
  line: number;
  day: string;
  expected: string;
  found: string;
}

export type BalanceCheck =
  | { status: "none" }
  | { status: "ok" }
  | { status: "wrong"; checked: number; breaks: number; first: BalanceBreak };

export interface StatementPreview {
  layout: StatementLayout;
  /** The first values in each column, by column name. */
  examples: Record<string, string[]>;
  /** How many files were read, and the names of those that weren't. */
  files: { used: number; empty: string[]; unusable: { name: string; reason: string }[] };
  /** The account has saved columns, but these are different. */
  columnsChanged: boolean;
  /** Another account whose saved columns are these, when this account's are different. */
  columnsMatch: string | null;
  /** Roles that still need a column before the file can be read. */
  missing: ("date" | "description" | "amount")[];
  questions: StatementQuestion[];
  currencyInFile: boolean;
  /** Dates in this file need a day or month order. */
  datesNeedOrder: boolean;
  /** Lines before or after the transactions that aren't part of the table. */
  skippedLines: number;
  transactions: number;
  /** Rows left out because another of the files has them too. */
  repeated: number;
  /** Money out and money in, one pair for each currency. */
  totals: { out: string; in: string }[];
  /** Periods that the balances show no file covers. */
  gaps: { after: string; before: string }[];
  from: string | null;
  to: string | null;
  /** A few transactions to check: those around a gap in the balance, else new ones, else any. */
  sample: { line: number; day: string; time: string | null; description: string; amount: string }[];
  balance: BalanceCheck;
  pending: number;
  declined: number;
  rejected: { count: number; reasons: { reason: string; places: string[]; count: number }[] };
  added: number;
  alreadyImported: number;
  /** Stored transactions the changed columns would correct. */
  corrected: number;
  /** Stored transactions the changed columns can't read, which stay as they are. */
  unreadable: number;
  /** New transactions that may repeat others under a different description; 0 unless there are enough to suspect it. */
  lookalikes: number;
  /** Another account that already has most of this file. */
  otherAccount: string | null;
}

/** Changes what one column holds, and forgets the decisions that rested on the columns it replaces. */
export function assignColumn(layout: StatementLayout, column: string, role: ColumnRole | null): StatementLayout {
  const before = COLUMN_ROLES.find((candidate) => layout.roles[candidate] === column);
  const roles = { ...layout.roles };
  if (before) delete roles[before];
  if (role) roles[role] = column;
  if (role === "amount") {
    delete roles.moneyIn;
    delete roles.moneyOut;
  } else if (role === "moneyIn" || role === "moneyOut") delete roles.amount;
  const touches = (...kinds: ColumnRole[]) => kinds.some((kind) => kind === before || kind === role);
  return {
    ...layout,
    roles,
    ...(touches("date", "time") ? { dateOrder: null, hasTimes: null } : {}),
    ...(touches("amount", "moneyIn", "moneyOut", "balance")
      ? { decimal: null, negativeIs: null, plusIsIn: null, moneyOutNegative: null, balanceOwed: null, currency: null } : {}),
  };
}

/** The name an upload is stored under. Banks reuse file names, and one may say which bank or account it is, so this is one no bank would give. */
export const uploadName = (hash: string) => `timeline-upload-${Date.now()}-${hash.slice(0, 8)}.csv`;
export const isUploadName = (name: string) => /^timeline-upload-\d+-[0-9a-f]{8}\.csv$/.test(name);
