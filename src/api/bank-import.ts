import { type Context, Hono } from "hono";
import { z } from "zod";
import { getAppStateDb } from "../db/app-state";
import type { QueryExecutor } from "../db/pool";
import { getInboxSourceRow, listInboxSourceRows, saveStatementSettings } from "../inbox/sources-store";
import { listJobs } from "../jobs/store";
import { joinFiles, readFiles, type StatementFile, type StatementSet } from "../platforms/bank/files";
import { describeStatement } from "../platforms/bank/preview";
import { STORED_ROWS_SQL, storedCells, type StoredRow } from "../platforms/bank/plan";
import { statementHash } from "../platforms/bank/parser";
import { sameColumns, sameReading } from "../platforms/bank/read";
import { COLUMN_ROLES, MAX_STATEMENT_BYTES, type StatementLayout, type StatementPreview, uploadName } from "../platforms/bank/shared/statement";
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
  constructor(message: string, readonly status: 400 | 404 | 409 | 413 = 400) {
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

function nothingToRead({ empty, unusable }: StatementSet): Refusal {
  const [only, ...others] = [...unusable, ...empty.map((name) => ({ name, reason: "It has headings but no transactions." }))];
  if (only && others.length === 0) return new Refusal(only.reason);
  return new Refusal([only, ...others].map((file) => `${file?.name}: ${file?.reason}`).join(" "));
}

async function chosenFiles(uploads: readonly unknown[]): Promise<StatementFile[]> {
  const files = uploads.filter((file) => file instanceof File);
  if (files.length === 0) throw new Refusal("Choose a CSV file.");
  if (files.reduce((total, file) => total + file.size, 0) > MAX_STATEMENT_BYTES) throw new Refusal("Choose files smaller than 10 MB in total.", 413);
  return Promise.all(files.map(async (file) => ({ name: file.name, bytes: await file.bytes() })));
}

async function previewRequest(c: Context, timelineDb: QueryExecutor) {
  const body = await c.req.parseBody({ all: true });
  const files = await chosenFiles([body.files].flat());
  const source = typeof body.source === "string" ? getInboxSourceRow(getAppStateDb(), body.source) : null;
  if (body.source !== undefined && source?.config.parser !== "bank") throw new Refusal("That bank account is no longer in Sync.", 404);
  const { layout: saved = null, others = [] } = source?.config.statement ?? {};
  // Every account's rows, to notice files that belong to another one.
  const rows = await timelineDb.query<StoredRow>(STORED_ROWS_SQL);
  const chosen = parseLayout(body.layout);
  const set = readFiles(files, chosen, saved, others, storedCells(rows, source?.config.account ?? null));
  const { reading } = set;
  if (!reading) throw nothingToRead(set);
  const accounts = bankAccounts();
  const described = describeStatement({ ...set, reading }, rows, source?.config.account ?? null, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const nameOf = (account: string | null) => accounts.find((row) => row.config.account === account)?.config.accountName ?? account;
  const otherLayouts = [...(saved ? [saved] : []), ...others].filter((layout) => !sameColumns(layout, reading.layout));
  const columnsChanged = saved !== null && otherLayouts.length > others.length;
  const sameLayout = accounts.find((row) => row.name !== source?.name && row.config.statement && sameColumns(row.config.statement.layout, reading.layout));
  const preview: StatementPreview = {
    ...described,
    otherAccount: nameOf(described.otherAccount),
    columnsChanged,
    columnsMatch: columnsChanged ? nameOf(sameLayout?.config.account ?? null) : null,
  };
  return { body, set, source, preview, otherLayouts, readAsSeen: !chosen || sameReading(chosen, reading.layout) };
}

async function answer(c: Context, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refusal) return c.json({ error: error.message }, error.status);
    if (error instanceof StatementError) return c.json({ error: error.message }, 400);
    throw error;
  }
}

export function createBankImportRoutes(timelineDb: QueryExecutor) {
  return new Hono()
    .post("/api/inbox/bank/preview", (c) => answer(c, async () => {
      c.header("Cache-Control", "no-store");
      return c.json((await previewRequest(c, timelineDb)).preview);
    }))

    // Saves the columns the owner has just checked, then queues the files as one upload.
    .post("/api/inbox/bank/import", (c) => answer(c, () => oneAtATime(async () => {
      const { body, set, source, preview, otherLayouts, readAsSeen } = await previewRequest(c, timelineDb);
      if (!source) throw new Refusal("Choose the account these transactions belong to.");
      // A screen opened before a rename still shows the old name, which may be another account's by now.
      const name = source.config.accountName ?? source.config.account;
      if (body.account !== name) throw new Refusal(`This account is now called "${name}". Go back to Sources and choose it again.`, 409);
      if (preview.missing.length > 0 || preview.questions.length > 0) throw new Refusal("Answer the questions about these transactions first.", 409);
      if (preview.balance.status === "wrong" && body.unbalanced !== "1") throw new Refusal("The balance doesn't add up. Check it before importing.", 409);
      if (!readAsSeen || body.added !== String(preview.added) || body.corrected !== String(preview.corrected)) {
        throw new Refusal("This account has changed since you checked these transactions. Check them again.", 409);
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
      if (!saveStatementSettings(db, source.name, { layout: preview.layout, others: otherLayouts, reviewedFile, corrects: preview.corrected }, source.updatedAt)) {
        throw new Refusal("This account was changed somewhere else. Choose the files again.", 409);
      }
      // Importing a file again is how a mistake is corrected, so forget that it was processed.
      db.run("DELETE FROM processed_files WHERE source = ? AND file_hash = ?", [source.name, reviewedFile]);
      return storeUpload(c, target, async (path) => void await Bun.write(path, bytes));
    })));
}
