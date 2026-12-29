/**
 * Opens PDF statements as the CSV the importer reads. A PDF is read on a thread
 * of its own, which is stopped when it takes too long or too much memory.
 */

import { getPdfWorkerPath } from "../../runtime-paths";
import type { StatementFile } from "./files";
import type { PdfTable } from "./pdf-layout";
import type { PdfReply } from "./pdf-worker";
import { MAX_STATEMENT_BYTES, type PdfTableOption } from "./shared/statement";
import { StatementError } from "./table";

const LONGEST_MS = 15_000;
/** How much the whole process may grow meanwhile. An ordinary statement takes a few megabytes. */
const MOST_MEMORY = 600 * 1024 * 1024;

export const isPdf = (bytes: Uint8Array): boolean => new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).includes("%PDF-");

const DAMAGED = "This PDF can’t be read, so it may be damaged. Download it again.";

function readInWorker(bytes: Uint8Array, signal?: AbortSignal): Promise<PdfReply> {
  const worker = new Worker(getPdfWorkerPath());
  const before = process.memoryUsage().rss;
  const started = performance.now();
  return new Promise<PdfReply>((resolve) => {
    const watch = setInterval(() => {
      if (signal?.aborted) resolve({ failed: "Aborted" });
      else if (performance.now() - started > LONGEST_MS) resolve({ refused: "This PDF takes too long to read." });
      else if (process.memoryUsage().rss - before > MOST_MEMORY) resolve({ refused: "This PDF takes too much memory to read." });
    }, 50);
    worker.onmessage = (event: MessageEvent<PdfReply>) => resolve(event.data);
    worker.onerror = () => resolve({ failed: "WorkerError" });
    worker.addEventListener("close", () => { clearInterval(watch); resolve({ failed: "WorkerClosed" }); });
    worker.postMessage(bytes);
  }).finally(() => worker.terminate());
}

let reading: Promise<unknown> = Promise.resolve();

/** The tables in a PDF, in order. One PDF is read at a time, so that several can't add up to what one may take. */
async function readPdf(bytes: Uint8Array, signal?: AbortSignal): Promise<PdfTable[]> {
  const run = reading.then(() => {
    signal?.throwIfAborted();
    return readInWorker(bytes, signal);
  });
  reading = run.catch(() => {});
  const reply = await run;
  signal?.throwIfAborted();
  if ("tables" in reply) return reply.tables;
  if ("refused" in reply) throw new StatementError(reply.refused);
  console.warn(`A PDF statement couldn't be read: ${reply.failed}`);
  throw new StatementError(DAMAGED);
}

/** Whether a table is known only by its place in the statement, which can be another account's in the next one. */
export const isByOrder = (key: string | null): boolean => key?.includes("#") ?? false;

const NO_TABLE = "It doesn’t have the table this account is read from.";

/** One table of a PDF as a CSV file. One that says money moved when no row could be read is refused. */
function toCsv(file: StatementFile, table: PdfTable): StatementFile {
  const amounts = (texts: readonly string[]) => new Set(texts.map((text) => text.replace(/[^\d]/g, "")));
  const { opening, closing, moneyIn, moneyOut } = table.stated;
  const moved = [...moneyIn, ...moneyOut].some((amount) => /[1-9]/.test(amount)) || (opening.length > 0 && closing.length > 0 && amounts([...opening, ...closing]).size > 1);
  if (table.pages.length === 1 && moved) return { ...file, refused: "It says money moved, but no transactions could be read from it." };
  return { name: file.name, bytes: new TextEncoder().encode(table.csv), pdf: { title: table.title, pages: table.pages, stated: table.stated, unclearYear: table.unclearYear } };
}

export interface OpenedFiles {
  files: StatementFile[];
  /** The key of the table read, when one had to be chosen or was asked for. */
  table: string | null;
  /** Every table, when there is a choice. */
  tables: PdfTableOption[];
}

/** How long one import may spend on PDFs, whatever each of them takes. */
const LONGEST_TOTAL_MS = 45_000;

/** The tables of each file that is a PDF. One that can't be read keeps the reason. */
async function readTables(files: readonly StatementFile[], signal?: AbortSignal): Promise<{ file: StatementFile; tables: PdfTable[] | null }[]> {
  const until = performance.now() + LONGEST_TOTAL_MS;
  let size = 0;
  const read: { file: StatementFile; tables: PdfTable[] | null }[] = [];
  for (const file of files) {
    try {
      if (isPdf(file.bytes) && performance.now() > until) throw new StatementError("There wasn’t time to read this PDF. Choose fewer at once.");
      const tables = isPdf(file.bytes) ? await readPdf(file.bytes, signal) : null;
      // As they will be stored, with a separator after each.
      size += tables?.reduce((total, { csv }) => total + Buffer.byteLength(csv) + 1, 0) ?? 0;
      if (size > MAX_STATEMENT_BYTES) throw new StatementError("Together these PDFs have too much text. Choose fewer at once.");
      read.push({ file, tables });
    } catch (error) {
      if (!(error instanceof StatementError)) throw error;
      read.push({ file: { ...file, refused: error.message }, tables: null });
    }
  }
  return read;
}

/**
 * Turns each PDF among the files into the CSV of one of its tables: the one
 * wanted, or else the first of the first PDF that has several. A table is known
 * by its title in all of them, since their order can change. A PDF that can't
 * be read, or doesn't have the table, keeps the reason.
 */
export async function openFiles(files: readonly StatementFile[], wanted: string | null = null, signal?: AbortSignal): Promise<OpenedFiles> {
  const read = await readTables(files, signal);
  const pdfs = read.flatMap(({ tables }) => (tables ? [tables] : []));
  const key = wanted ?? pdfs.find((tables) => tables.length > 1)?.[0]?.key ?? null;
  const chosen = (tables: readonly PdfTable[]) => (key === null ? tables[0] : tables.find((table) => table.key === key));
  const options = new Map<string, PdfTableOption>();
  for (const { key: name, title, pages } of pdfs.some((tables) => tables.length > 1 || !chosen(tables)) ? pdfs.flat() : []) {
    const option = options.get(name) ?? { key: name, title, transactions: 0 };
    options.set(name, { ...option, transactions: option.transactions + pages.length - 1 });
  }
  return {
    files: read.map(({ file, tables }) => {
      if (!tables) return file;
      const table = chosen(tables);
      return table ? toCsv(file, table) : { ...file, refused: NO_TABLE };
    }),
    table: pdfs.some(chosen) ? key : null,
    tables: [...options.values()],
  };
}
