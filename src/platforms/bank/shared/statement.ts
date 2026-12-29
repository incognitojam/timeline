/** More than anyone's history needs. The shortest rows take about a second a megabyte to read, and the API waits meanwhile. */
export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;
/** For PDFs, which hold far less than their size, and are read away from the API: a year of them chosen together. */
export const MAX_PDF_BYTES = 50 * 1024 * 1024;

/** Why files chosen together are too large, if they are. */
export function tooLarge(files: readonly { size: number; pdf: boolean }[]): string | null {
  const sizeOf = (some: readonly { size: number }[]) => some.reduce((total, { size }) => total + size, 0);
  if (sizeOf(files) > MAX_PDF_BYTES) return "Choose files smaller than 50 MB in total.";
  return sizeOf(files.filter(({ pdf }) => !pdf)) > MAX_STATEMENT_BYTES ? "Choose CSV files smaller than 10 MB in total." : null;
}

/** What a column of a bank statement can hold. */
export const COLUMN_ROLES = [
  "date", "time", "description", "party", "amount", "moneyOut", "moneyIn", "balance",
  "currency", "id", "category", "notes", "status", "address", "town", "postcode",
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
  address: "Address",
  town: "Town or city",
  postcode: "Postcode",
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
  /** The key of the table this account is read from in PDFs, once one has had several. */
  table?: string;
}

/** A choice only the owner can make. Each option carries the layout it leads to. */
export interface StatementQuestion {
  id: string;
  text: string;
  options: { label: string; detail?: string; layout: StatementLayout }[];
}

/** Something a statement prints about a table that the transactions read from it can be held against. */
export type StatedFigure = "in" | "out" | "balance" | "opening" | "closing";

/** What a PDF statement prints about a table of its own, as printed. Several for one figure when it appears more than once. */
export interface StatedAmounts {
  opening: string[];
  closing: string[];
  moneyIn: string[];
  moneyOut: string[];
}

export interface BalanceBreak {
  /** Such as "line 5", with the file's name when several are read together. */
  place: string;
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
  sample: { day: string; time: string | null; description: string; amount: string }[];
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
  /** New transactions that may repeat others with the same day and amount. */
  lookalikes: number;
  /** Another account that already has most of this file. */
  otherAccount: string | null;
  /** Only when a PDF was read. */
  pdf: PdfPreview | null;
}

export interface PdfTableOption {
  /** Its title without any dates, and whatever else it takes to tell it from the others. */
  key: string;
  title: string;
  transactions: number;
}

export interface PdfPreview {
  /** The key of the table that was read, when there was a choice or the account has one saved. */
  table: string | null;
  /** The tables to choose from, each an account of its own. Empty when there is no choice. */
  tables: PdfTableOption[];
  /**
   * Where a statement's own figures disagree with what was read. `balance` is how
   * far the balance moved, `opening` and `closing` balances. `balancesAgree` when the balance after every row still
   * follows, so only the printed total is different.
   */
  differences: { file: string | null; figure: StatedFigure; says: string; read: string; balancesAgree: boolean }[];
  /** Files with nothing to show whether every transaction was read, and read right. */
  unconfirmed: string[];
  /** Files whose dates have no year and could be in more than one. */
  unclearYear: string[];
  /** One title for each account, when files read together name more than one. */
  differentTitles: string[];
  /** The table the account was last read from and this one, when they aren't the same, or only their order says they are. */
  otherTable: { saved: string; read: string } | null;
}

/**
 * What should be looked at before importing, each with what it rests on, so
 * that one which has changed is another. The import goes ahead only with those
 * that were on screen.
 */
export function doubts({ balance, otherAccount, columnsMatch, lookalikes, pdf }: StatementPreview): string[] {
  const each = (kind: string, values: readonly unknown[] = []) => values.filter(Boolean).map((value) => JSON.stringify([kind, value]));
  return [
    ...each("balance", [balance.status === "wrong" && balance]),
    ...each("other account", [otherAccount]),
    ...each("columns", [columnsMatch]),
    ...each("lookalikes", [lookalikes]),
    ...each("difference", pdf?.differences.filter(({ balancesAgree }) => !balancesAgree)),
    ...each("unconfirmed", pdf?.unconfirmed),
    ...each("year", pdf?.unclearYear),
    ...each("title", pdf?.differentTitles),
    ...each("table", [pdf?.otherTable]),
  ];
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
