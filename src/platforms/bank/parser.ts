/**
 * Bank statement importer
 *
 * Reads any bank's CSV, or a PDF's table turned into one, with the columns saved for the account (see
 * `StatementSettings`). A file its owner has previewed imports as previewed.
 * Any other file, such as one dropped in the inbox folder, imports only when
 * nothing about it needs a person: the refusal says what does, in counts and
 * never in the statement's own words, because it is logged.
 */

import type { ParserContext, ParserResult } from "../../inbox/process";
import { getAppStateDb } from "../../db/app-state";
import { onImportComplete } from "../../db/import-hooks";
import type { Database } from "../../db/sqlite";
import { getInboxSourceRow, saveSettledLayouts } from "../../inbox/sources-store";
import { splitFiles, type StatementFile } from "./files";
import { isByOrder, isPdf, openFiles } from "./pdf";
import { type ImportPlan, otherAccount, planImport, STORED_ROWS_SQL, type StoredRow } from "./plan";
import { combineTables, readTable, sameColumns, type StatementReading } from "./read";
import { MAX_PDF_BYTES, MAX_STATEMENT_BYTES, type StatementLayout, type StatementSettings } from "./shared/statement";
import { checkStated, settleSign } from "./stated";
import { findTable, StatementError } from "./table";

const REVIEW = "Import this file from Sync to check it.";

const TOO_LARGE = "This file is too large to be a statement.";

const LONGEST_NAME = 60;

/** An account name as stored: one line, with nothing invisible in it, since it is written out in replies and exports. */
export function normaliseAccountName(name: string): string {
  const plain = name.normalize("NFC").replace(/\s/g, " ").replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "").replace(/ +/g, " ").trim();
  if (!plain) throw new Error("Give the account a name");
  if (plain.length > LONGEST_NAME) throw new Error(`Use a name of up to ${LONGEST_NAME} characters`);
  return plain;
}

export const statementHash = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Rows only a person can settle, whatever the account already has. */
function unsettled(reading: StatementReading): string | null {
  if (reading.missing.length > 0 || reading.questions.length > 0) return "This file can be read more than one way.";
  // With no header, a skipped first line could be a transaction that can't be read.
  if (!reading.table.header && reading.table.linesAbove > 0) return `${count(reading.table.linesAbove, "line", "lines")} above the first transaction can't be read.`;
  if (reading.rejected.length > 0) return `${count(reading.rejected.length, "row", "rows")} can't be read.`;
  return null;
}

/** Why a PDF's own figures don't show that it was read right. A PDF nobody has previewed needs some that do. */
function unproven(reading: StatementReading, file: StatementFile | null): string | null {
  if (!file?.pdf) return null;
  if (file.pdf.unclearYear) return "This PDF's dates have no year, and could be in more than one.";
  const { confirmed, differences } = checkStated(reading, 0, file.pdf.stated);
  if (differences.length > 0) return "The transactions don't match the totals or balances this PDF gives.";
  return confirmed ? null : "This PDF gives no totals or balances to check every transaction against.";
}

/** Only the account's own table is read. One known by its order alone could be another account's in the next statement. */
async function openPdf(bytes: Uint8Array, table: string | undefined): Promise<StatementFile | null> {
  const { files: [file], table: read, tables } = await openFiles([{ name: "", bytes }], table);
  if (tables.length > 1 && table === undefined) throw new StatementError(`This PDF has several tables. ${REVIEW}`);
  if (isByOrder(read)) throw new StatementError(`This PDF has several tables with the same name. ${REVIEW}`);
  if (file?.refused !== undefined) throw new StatementError(`${file.refused} ${REVIEW}`);
  return file ?? null;
}

/** What the preview would warn about before adding these transactions. */
function doubts(reading: StatementReading, plan: ImportPlan, others: readonly StoredRow[]): string | null {
  if (reading.balance.status === "wrong") return `The balance doesn't add up in ${count(reading.balance.breaks, "place", "places")}.`;
  if (reading.gaps.length > 0) return "Transactions seem to be missing from this file.";
  if (plan.lookalikes > 0) return `${count(plan.lookalikes, "row", "rows")} may already be imported.`;
  if (otherAccount(others, null, reading.transactions) !== null) return "Another account already has most of these transactions.";
  return null;
}

export interface StatementResult {
  added: number;
  corrected: number;
}

/** Opens a file with the account's columns, those of its last files or of any before them. Null when it has no transactions. */
async function readStatementFile(bytes: Uint8Array, settings: StatementSettings | undefined): Promise<{ reading: StatementReading; pdf: StatementFile | null } | null> {
  const pdf = isPdf(bytes) ? await openPdf(bytes, settings?.table) : null;
  if (!pdf && bytes.length > MAX_STATEMENT_BYTES) throw new StatementError(TOO_LARGE);
  const texts = splitFiles(pdf?.bytes ?? bytes);
  const tablesWith = (columns: readonly string[] | null) => texts.map((text) => findTable(text, columns)).filter((table) => table.rows.length > 0);
  const known = settings && [settings.layout, ...(settings.others ?? [])].find((layout) => tablesWith(layout.columns).every((table) => sameColumns(layout, table)));
  const [first, ...others] = tablesWith((known ?? settings?.layout)?.columns ?? null);
  // A period without transactions has nothing to import, whatever its columns.
  if (!first) return null;
  if (!settings) throw new StatementError(`This account has no columns saved yet. ${REVIEW}`);
  if (!known) throw new StatementError(`This file's columns are different from this account's earlier files. ${REVIEW}`);
  const table = combineTables([first, ...others]);
  const readWith = (layout: StatementLayout) => readTable(table, layout);
  return { reading: settleSign(readWith(known), [pdf?.pdf?.stated], readWith), pdf };
}

export async function importStatement(
  db: Database,
  filePath: string,
  account: string,
  settings: StatementSettings | undefined,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  /** Saves the layout with what this file settled, before any transaction rests on it. */
  saveLayout: (layout: StatementLayout) => void = () => {},
): Promise<StatementResult> {
  const file = Bun.file(filePath);
  if (file.size > MAX_PDF_BYTES) throw new StatementError(TOO_LARGE);
  const bytes = await file.bytes();
  const opened = await readStatementFile(bytes, settings);
  if (!opened || !settings) return { added: 0, corrected: 0 };
  const { reading, pdf } = opened;
  // A PDF chosen on the import screen was kept as the CSV read from it.
  const reviewed = settings.reviewedFile === statementHash(pdf?.bytes ?? bytes);
  const problem = unsettled(reading);
  if (problem && !reviewed) throw new StatementError(`${problem} ${REVIEW}`);
  if (reading.missing.length > 0 || reading.questions.length > 0) throw new Error("A reviewed statement still has open questions");

  const insert = db.prepare(`
    INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, location_name, tags, raw_data, import_batch)
    VALUES ('bank', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const update = db.prepare("UPDATE events SET type = ?, timestamp = ?, title = ?, content = ?, location_name = ?, tags = ?, raw_data = ? WHERE id = ?");
  const importBatch = `bank-${Date.now()}`;
  const result = db.transaction((): StatementResult => {
    const rows = db.query<StoredRow, []>(STORED_ROWS_SQL).all();
    const plan = planImport(rows.filter((row) => row.source_account === account), reading, timeZone);
    if (!reviewed) {
      const doubt = plan.add.length > 0 ? unproven(reading, pdf) ?? doubts(reading, plan, rows.filter((row) => row.source_account !== account)) : null;
      if (doubt) throw new StatementError(`${doubt} ${REVIEW}`);
    }
    // Only someone who has seen what would change may change what is already imported.
    const correct = reviewed ? plan.correct : [];
    if (correct.length > (settings.corrects ?? correct.length)) throw new StatementError(`This account has changed since this file was checked. ${REVIEW}`);
    saveLayout(reading.layout);
    for (const event of correct) {
      update.run(event.type, event.timestamp, event.title, event.content, event.location_name, event.tags, event.raw_data, event.id);
    }
    for (const event of plan.add) {
      insert.run(event.sourceId, account, event.type, event.timestamp, event.title, event.content, event.location_name, event.tags, event.raw_data, importBatch);
    }
    return { added: plan.add.length, corrected: correct.length };
  }).immediate();
  onImportComplete(db);
  console.log(
    `Bank statement: +${result.added} events, ${result.corrected} corrected, ${reading.transactions.length - result.added} already imported, ` +
      `${reading.pending} pending, ${reading.declined} declined, ${reading.rejected.length} unreadable`,
  );
  return result;
}

/** The inbox entry point. Reads the columns when it runs, since saving them doesn't restart the watcher. */
export async function processStatementFile(
  db: Database,
  filePath: string,
  account: string | null,
  context?: ParserContext,
): Promise<ParserResult> {
  if (!account) throw new Error("bank parser requires a source account");
  if (!context?.sourceName) throw new Error("bank parser requires its inbox source's name");
  const { sourceName } = context;
  const settings = getInboxSourceRow(getAppStateDb(), sourceName)?.config.statement;
  const result = await importStatement(db, filePath, account, settings, undefined, (layout) => {
    const settled = (saved: StatementLayout) => (sameColumns(saved, layout) ? layout : saved);
    if (settings && !saveSettledLayouts(getAppStateDb(), sourceName, settings, { ...settings, layout: settled(settings.layout), others: settings.others?.map(settled) })) {
      throw new StatementError(`This account's columns were changed while this file was read. ${REVIEW}`);
    }
  });
  return { eventsAdded: result.added, eventsUpdated: result.corrected, detectedType: "bank" };
}
