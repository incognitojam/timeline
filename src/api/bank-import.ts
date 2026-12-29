import { type Context, Hono } from "hono";
import { z } from "zod";
import { getAppStateDb } from "../db/app-state";
import type { QueryExecutor } from "../db/pool";
import { getInboxSourceRow, listInboxSourceRows, saveStatementSettings } from "../inbox/sources-store";
import { listJobs } from "../jobs/store";
import { joinFiles, readFiles, type StatementFile, type StatementSet } from "../platforms/bank/files";
import { describeStatement } from "../platforms/bank/preview";
import { isByOrder, isPdf, type OpenedFiles, openFiles } from "../platforms/bank/pdf";
import { STORED_ROWS_SQL, storedCells, type StoredRow } from "../platforms/bank/plan";
import { statementHash } from "../platforms/bank/parser";
import { sameColumns, sameReading } from "../platforms/bank/read";
import { COLUMN_ROLES, doubts, type StatementLayout, type StatementPreview, tooLarge, uploadName } from "../platforms/bank/shared/statement";
import { StatementError } from "../platforms/bank/table";
import { isCurrency } from "../platforms/bank/values";
import { oneAtATime } from "./inbox-sources";
import { storeUpload, uploadTarget } from "./status";

const layoutSchema: z.ZodType<StatementLayout> = z.strictObject({
  columns: z.array(z.string()).min(2),
  header: z.boolean(),
  roles: z.partialRecord(z.enum(COLUMN_ROLES), z.string()),
  dateOrder: z.enum(["dmy", "mdy"]).nullable(),
  hasTimes: z.boolean().nullable(),
  plusIsIn: z.boolean().nullable(),
  decimal: z.enum([".", ","]).nullable(),
  negativeIs: z.enum(["out", "in"]).nullable(),
  moneyOutNegative: z.boolean().nullable(),
  balanceOwed: z.boolean().nullable(),
  currency: z.string().refine(isCurrency).nullable(),
  statuses: z.record(z.string(), z.enum(["done", "pending", "declined"])),
}).refine((layout) => Object.values(layout.roles).every((name) => layout.columns.includes(name)));

/** A request that can't go ahead, with the reason to show. */
class Refusal extends Error {
  /** `pdf` has a PDF's tables, to choose another when `table` can't be read. */
  constructor(message: string, readonly status: 400 | 404 | 409 | 413 = 400, readonly pdf: Pick<OpenedFiles, "table" | "tables"> = { table: null, tables: [] }) {
    super(message);
  }
}

function parseLayout(text: unknown): StatementLayout | null {
  if (text === undefined) return null;
  try {
    return layoutSchema.parse(JSON.parse(String(text)));
  } catch {
    throw new Refusal("The chosen columns aren't valid. Choose the files again.");
  }
}

/** Every bank account by the `source_account` its transactions are stored under. */
function bankAccounts() {
  return listInboxSourceRows(getAppStateDb()).filter((row) => row.config.parser === "bank");
}

function nothingToRead({ empty, unusable }: StatementSet, pdf: Pick<OpenedFiles, "table" | "tables">): Refusal {
  const [only, ...others] = [...unusable, ...empty.map((name) => ({ name, reason: "It has headings but no transactions." }))];
  const reason = only && others.length === 0 ? only.reason : [only, ...others].map((file) => `${file?.name}: ${file?.reason}`).join(" ");
  return new Refusal(reason, 400, pdf);
}

const MOST_FILES = 100;

async function chosenFiles(uploads: readonly unknown[]): Promise<StatementFile[]> {
  const files = uploads.filter((file) => file instanceof File);
  if (files.length === 0) throw new Refusal("Choose a statement.");
  if (files.length > MOST_FILES) throw new Refusal(`Choose up to ${MOST_FILES} files at once.`, 413);
  const read = await Promise.all(files.map(async (file) => ({ name: file.name, bytes: await file.bytes() })));
  const refused = tooLarge(read.map(({ bytes }) => ({ size: bytes.length, pdf: isPdf(bytes) })));
  if (refused) throw new Refusal(refused, 413);
  return read;
}

function chosenAccount(name: unknown) {
  const source = typeof name === "string" ? getInboxSourceRow(getAppStateDb(), name) : null;
  if (name !== undefined && source?.config.parser !== "bank") throw new Refusal("That bank account is no longer in Sync.", 404);
  return source;
}

/** Reads the uploaded files, which can take a while for PDFs, so nothing else should be waiting for it. */
async function openRequest(c: Context) {
  const body = await c.req.parseBody({ all: true });
  const uploads = await chosenFiles([body.files].flat());
  const opened = await openFiles(uploads, typeof body.table === "string" ? body.table : chosenAccount(body.source)?.config.statement?.table, c.req.raw.signal);
  const { files, table, tables } = opened;
  if (isByOrder(table) && files.filter(({ pdf }) => pdf).length > 1) {
    throw new Refusal("These PDFs have several tables with the same name, and only their order tells them apart. It can change from one PDF to the next, so choose these PDFs one at a time.", 400, { table, tables });
  }
  return { body, opened };
}

type OpenedRequest = Awaited<ReturnType<typeof openRequest>>;

async function previewRequest({ body, opened }: OpenedRequest, timelineDb: QueryExecutor) {
  const { files, table, tables } = opened;
  const source = chosenAccount(body.source);
  const { layout: saved = null, others = [] } = source?.config.statement ?? {};
  // Every account's rows, to notice files that belong to another one.
  const rows = await timelineDb.query<StoredRow>(STORED_ROWS_SQL);
  const chosen = parseLayout(body.layout);
  const set = readFiles(files, chosen, saved, others, storedCells(rows, source?.config.account ?? null));
  const { reading } = set;
  if (!reading) throw nothingToRead(set, { table, tables });
  const accounts = bankAccounts();
  const described = describeStatement({ ...set, table, tables, reading }, rows, source?.config.account ?? null, Intl.DateTimeFormat().resolvedOptions().timeZone, source?.config.statement?.table);
  const nameOf = (account: string | null) => accounts.find((row) => row.config.account === account)?.config.accountName ?? account;
  const otherLayouts = [...(saved ? [saved] : []), ...others].filter((layout) => !sameColumns(layout, reading.layout));
  const columnsChanged = saved !== null && otherLayouts.length > others.length;
  const sameLayout = accounts.find((row) => row.name !== source?.name && row.config.statement && sameColumns(row.config.statement.layout, reading.layout));
  const preview: StatementPreview = {
    ...described,
    otherAccount: nameOf(described.otherAccount),
    columnsChanged,
    // Every PDF's columns have the same names.
    columnsMatch: columnsChanged && !described.pdf ? nameOf(sameLayout?.config.account ?? null) : null,
  };
  return { set, source, preview, otherLayouts, readAsSeen: !chosen || sameReading(chosen, reading.layout) };
}

async function answer(c: Context, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refusal) return c.json({ error: error.message, ...(error.pdf.tables.length > 0 ? error.pdf : {}) }, error.status);
    if (error instanceof StatementError) return c.json({ error: error.message }, 400);
    // Nobody is waiting for the answer any more.
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
    throw error;
  }
}

/** Saves the columns the owner has just checked, then queues the files as one upload. */
async function importOpened(c: Context, request: OpenedRequest, timelineDb: QueryExecutor): Promise<Response> {
  const { body } = request;
  const { set, source, preview, otherLayouts, readAsSeen } = await previewRequest(request, timelineDb);
  if (!source) throw new Refusal("Choose the account these transactions belong to.");
  // A screen opened before a rename still shows the old name, which may be another account's by now.
  const name = source.config.accountName ?? source.config.account;
  if (body.account !== name) throw new Refusal(`This account is now called "${name}". Go back to Sources and choose it again.`, 409);
  if (preview.missing.length > 0 || preview.questions.length > 0) throw new Refusal("Answer the questions about these transactions first.", 409);
  const seen: unknown[] = [body.doubts].flat();
  if (!readAsSeen || doubts(preview).some((doubt) => !seen.includes(doubt)) || body.added !== String(preview.added) || body.corrected !== String(preview.corrected)) {
    throw new Refusal("Something has changed since you checked these transactions. Check them again.", 409);
  }
  const db = getAppStateDb();
  // The columns are kept once for each account, so an import still waiting for its own would read these.
  if (listJobs({ source: source.name, kind: "inbox-process", status: ["queued", "running"], limit: 1 }, db).length > 0) {
    throw new Refusal("This account is importing another file. Try again when it has finished.", 409);
  }

  const bytes = joinFiles(set.used);
  const reviewedFile = statementHash(bytes);
  const target = await uploadTarget(c, source.name, uploadName(reviewedFile));
  if (target instanceof Response) return target;
  if (!saveStatementSettings(db, source.name, { layout: preview.layout, others: otherLayouts, reviewedFile, corrects: preview.corrected, table: preview.pdf?.table ?? source.config.statement?.table }, source.updatedAt)) {
    throw new Refusal("This account was changed somewhere else. Choose the files again.", 409);
  }
  // Importing a file again is how a mistake is corrected, so forget that it was processed.
  db.run("DELETE FROM processed_files WHERE source = ? AND file_hash = ?", [source.name, reviewedFile]);
  return storeUpload(c, target, async (path) => void await Bun.write(path, bytes));
}

export function createBankImportRoutes(timelineDb: QueryExecutor) {
  return new Hono()
    .post("/api/inbox/bank/preview", (c) => answer(c, async () => {
      c.header("Cache-Control", "no-store");
      return c.json((await previewRequest(await openRequest(c), timelineDb)).preview);
    }))

    .post("/api/inbox/bank/import", (c) => answer(c, async () => {
      const request = await openRequest(c);
      return oneAtATime(() => importOpened(c, request, timelineDb));
    }));
}
