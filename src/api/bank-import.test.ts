import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config";
import { getAppStateDb } from "../db/app-state";
import { getDb } from "../db/schema";
import type { InboxSourceConfig } from "../config/types";
import { processSource } from "../inbox/process";
import { getInboxSourceRow, insertInboxSource, saveStatementSettings, updateInboxSource } from "../inbox/sources-store";
import { importStatement } from "../platforms/bank/parser";
import { printSeveral } from "../platforms/bank/pdf-fixtures";
import { doubts, type StatementPreview } from "../platforms/bank/shared/statement";
import { app } from "./index";
import { getStartupConfig, setServiceComponents } from "./status";

const SOURCE = "bank-api-test";
const dir = mkdtempSync(join(tmpdir(), "bank-api-"));
const previousConfig = getStartupConfig();

beforeAll(async () => {
  const config = await loadConfig();
  mkdirSync(join(dir, "inbox"));
  config.inbox = { ...config.inbox, base_path: join(dir, "inbox"), archive_path: join(dir, "archive"), sources: {} };
  setServiceComponents({ config });
  insertInboxSource(getAppStateDb(), SOURCE, { type: "local", local: SOURCE, parser: "bank", account: SOURCE, accountName: "Everyday account", patterns: ["*.csv"] });
});

afterAll(() => {
  setServiceComponents({ config: previousConfig });
  for (const sql of ["DELETE FROM inbox_sources WHERE name = ?", "DELETE FROM jobs WHERE source = ?"]) getAppStateDb().run(sql, [SOURCE]);
  rmSync(dir, { recursive: true, force: true });
});

function send(action: "preview" | "import", text: string | Record<string, string>, fields: Record<string, string> = {}) {
  const body = new FormData();
  for (const [name, content] of Object.entries(typeof text === "string" ? { "example-bank-statement.csv": text } : text)) body.append("files", new File([content], name));
  for (const [name, value] of Object.entries({ account: "Everyday account", added: "2", corrected: "0", ...fields })) body.set(name, value);
  return app.request(`/api/inbox/bank/${action}`, { method: "POST", body, headers: { "Sec-Fetch-Site": "same-origin" } });
}

const CLEAN = "Date,Description,Amount\n2026-01-15,Shop,-5.00\n2026-01-16,Pay,20.00";
const GAP = "Date,Description,Amount,Balance\n2026-01-15,A,-5.00,95.00\n2026-01-16,B,-3.00,92.00\n2026-01-17,C,-2.00,50.00\n2026-01-18,D,-2.00,48.00\n2026-01-19,E,-1.00,47.00\n2026-01-20,F,-1.00,46.00";

test("previews without saving, then saves the columns and queues the file under a neutral name", async () => {
  const response = await send("preview", CLEAN);
  expect(response.status).toBe(200);
  const preview = await response.json() as StatementPreview;
  expect(preview).toMatchObject({ transactions: 2, added: 2, alreadyImported: 0, questions: [], from: "2026-01-15", to: "2026-01-16" });
  expect(getInboxSourceRow(getAppStateDb(), SOURCE)?.config.statement).toBeUndefined();
  const version = getInboxSourceRow(getAppStateDb(), SOURCE)?.updatedAt;

  const imported = await send("import", CLEAN, { source: SOURCE, layout: JSON.stringify(preview.layout) });
  expect(await imported.json()).toMatchObject({ success: true, jobId: expect.any(Number) });
  expect(getInboxSourceRow(getAppStateDb(), SOURCE)?.config.statement?.layout.roles).toEqual({ date: "Date", description: "Description", amount: "Amount" });
  // The account's page can still save: nothing it edits has changed.
  expect(getInboxSourceRow(getAppStateDb(), SOURCE)?.updatedAt).toBe(version);
  expect(readdirSync(join(dir, "inbox", SOURCE))).toEqual([expect.stringMatching(/^timeline-upload-\d+-[0-9a-f]{8}\.csv$/)]);
});

test("reads several files as one import and names those it can't use", async () => {
  const later = CLEAN.replace("2026-01-15,Shop,-5.00", "2026-01-17,Cafe,-3.00");
  const files = { "a.csv": CLEAN, "b.csv": later, "c.csv": "Date,Description,Amount\n", "d.csv": "Posted on,Merchant,Value\n2026-01-15,Shop,-5.00" };
  const preview = await (await send("preview", files, { source: SOURCE })).json() as StatementPreview;
  expect(preview).toMatchObject({
    transactions: 3, repeated: 1, totals: [{ out: "£8.00", in: "£20.00" }],
    files: { used: 2, empty: ["c.csv"], unusable: [{ name: "d.csv", reason: "Its columns are different from the other files’." }] },
  });
  for (const file of readdirSync(join(dir, "inbox", SOURCE))) rmSync(join(dir, "inbox", SOURCE, file));
  expect(await (await send("import", CLEAN, { source: SOURCE })).json()).toMatchObject({ error: expect.stringContaining("importing another file") });
  getAppStateDb().run("DELETE FROM jobs WHERE source = ?", [SOURCE]);
  const chosen = { source: SOURCE, layout: JSON.stringify(preview.layout) };
  // Something else was imported after this preview.
  for (const [added, corrected] of [["2", "0"], ["3", "1"]] as const) expect((await send("import", files, { ...chosen, added, corrected })).status).toBe(409);
  // The same counts, but read another way than the screen showed.
  const { config, updatedAt } = getInboxSourceRow(getAppStateDb(), SOURCE) ?? { config: null, updatedAt: "" };
  if (!config?.statement) throw new Error("No columns saved");
  const open = { ...preview.layout, decimal: null };
  expect((await send("import", files, { ...chosen, layout: JSON.stringify(open), added: "3" })).status).toBe(409);
  expect(getInboxSourceRow(getAppStateDb(), SOURCE)).toMatchObject({ config, updatedAt });
  expect((await send("import", files, { ...chosen, added: "3" })).status).toBe(200);
  expect(readdirSync(join(dir, "inbox", SOURCE))).toHaveLength(1);

  const nothing = await send("preview", { "c.csv": "Date,Description,Amount\n", "e.csv": "" });
  expect(nothing.status).toBe(400);
  expect((await nothing.json()).error).toBe("e.csv: There’s nothing in it. c.csv: It has headings but no transactions.");
});

test("notices files that belong to another account, even when most of them are older than what it has", async () => {
  const db = getDb();
  const rows = Array.from({ length: 24 }, (_, index) => `2025-${String((index % 12) + 1).padStart(2, "0")}-${index < 12 ? "05" : "20"},Shop ${index},-${index + 1}.00`).sort();
  const history = `Date,Description,Amount\n${rows.join("\n")}`;
  const path = join(dir, "recent.csv");
  await Bun.write(path, `Date,Description,Amount\n${rows.slice(-6).join("\n")}`);
  const { layout } = await (await send("preview", history)).json() as StatementPreview;
  await importStatement(db, path, "bank-other", { layout }, "UTC");
  insertInboxSource(getAppStateDb(), "bank-other", { type: "local", local: "bank-other", parser: "bank", account: "bank-other", accountName: "Savings", statement: { layout } });
  try {
    expect(await (await send("preview", history, { source: SOURCE })).json()).toMatchObject({ transactions: 24, otherAccount: "Savings" });
    expect(await (await send("preview", history, { source: "bank-other" })).json()).toMatchObject({ added: 18, alreadyImported: 6, otherAccount: null });
  } finally {
    getAppStateDb().run("DELETE FROM inbox_sources WHERE name = 'bank-other'");
    db.run("DELETE FROM events WHERE source = 'bank'");
    db.close();
  }
});

test("a file dropped in the folder that needs checking stays there, and its name goes in no message or log", async () => {
  const folder = join(dir, "dropped");
  mkdirSync(folder);
  const name = "statement-12345678-11223344.csv";
  await Bun.write(join(folder, name), GAP);
  const source = { type: "local", local: folder, parser: "bank", account: "bank-dropped" } as const;
  const { layout } = await (await send("preview", GAP)).json() as StatementPreview;
  insertInboxSource(getAppStateDb(), "bank-dropped", { ...source, statement: { layout } });
  const lines: string[] = [];
  const spies = (["log", "warn", "error"] as const).map((method) => spyOn(console, method).mockImplementation((...args) => void lines.push(args.map(String).join(" "))));
  try {
    const result = await processSource({ sources: { "bank-dropped": source }, inbox_path: dir }, "bank-dropped", source, { verbose: true });
    expect(result.errors).toEqual(["A file: The balance doesn't add up in 1 place. Import this file from Sync to check it."]);
    expect(readdirSync(folder)).toEqual([name]);
    // A move to the archive that fails names both paths.
    await Bun.write(join(folder, name), CLEAN);
    await Bun.write(join(dir, "blocked"), "");
    const { layout: clean } = await (await send("preview", CLEAN)).json() as StatementPreview;
    getAppStateDb().run("UPDATE inbox_sources SET config = json_set(config, '$.statement', json(?)) WHERE name = 'bank-dropped'", [JSON.stringify({ layout: clean })]);
    const blocked = await processSource({ sources: { "bank-dropped": source }, inbox_path: dir, archive_path: join(dir, "blocked") }, "bank-dropped", source, { verbose: true });
    expect(blocked.errors).toHaveLength(1);
    expect(blocked.errors.join()).not.toContain("12345678");
    expect(getAppStateDb().query<{ error: string | null }, []>("SELECT error FROM sync_log WHERE source = 'bank'").all().map(({ error }) => error).join()).not.toContain("12345678");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain("12345678");
  } finally {
    for (const spy of spies) spy.mockRestore();
    getAppStateDb().run("DELETE FROM inbox_sources WHERE name = 'bank-dropped'");
    getAppStateDb().run("DELETE FROM sync_log WHERE source = 'bank'");
    getAppStateDb().run("DELETE FROM processed_files WHERE source = 'bank-dropped'");
    const db = getDb();
    db.run("DELETE FROM events WHERE source = 'bank'");
    db.close();
  }
});

test("a dropped file saves what it settles, an edit made meanwhile keeps it, and other columns are remembered", async () => {
  const name = "bank-settles";
  const folder = join(dir, name);
  mkdirSync(folder);
  const PAID = "Date,Description,Paid out,Paid in";
  const source: InboxSourceConfig = { type: "local", local: folder, parser: "bank", account: name, accountName: "Savings", patterns: ["*.csv"] };
  const db = getAppStateDb();
  const saved = () => getInboxSourceRow(db, name)?.config.statement;
  insertInboxSource(db, name, source);
  try {
    const drop = async (text: string) => {
      await Bun.write(join(folder, "a.csv"), text);
      return processSource({ sources: { [name]: source }, inbox_path: dir }, name, source, {});
    };
    const { layout } = await (await send("preview", `${PAID}\n2026-01-15,Pay,,5.00`, { source: name })).json() as StatementPreview;
    saveStatementSettings(db, name, { layout }, getInboxSourceRow(db, name)?.updatedAt ?? "");
    const before = getInboxSourceRow(db, name);
    if (!before) throw new Error("No source");
    expect(layout.moneyOutNegative).toBeNull();
    expect(await drop(`${PAID}\n2026-01-16,Shop,-5.00,`)).toMatchObject({ eventsAdded: 1, errors: [] });
    expect(saved()?.layout.moneyOutNegative).toBe(true);

    // The account's page saves what it read before that import.
    const { statement: _, ...unsaved } = before.config;
    expect(updateInboxSource(db, name, unsaved, before.updatedAt)?.config.statement?.layout.moneyOutNegative).toBe(true);
    const latest = getInboxSourceRow(db, name)?.updatedAt ?? "";
    expect(updateInboxSource(db, name, { ...before.config, accountName: "Joint account" }, latest)?.config).toMatchObject({ accountName: "Joint account", statement: { layout: { moneyOutNegative: true } } });

    const other = "Date,Description,Amount\n2026-01-17,Shop,-1.00";
    const preview = await (await send("preview", other, { source: name })).json() as StatementPreview;
    expect(preview).toMatchObject({ columnsChanged: true, corrected: 0 });
    expect((await send("import", other, { source: name, account: "Joint account", layout: JSON.stringify(preview.layout), added: "1", doubts: doubts(preview)[0] ?? "" })).status).toBe(200);
    expect(saved()).toMatchObject({ layout: { roles: { amount: "Amount" } }, others: [{ moneyOutNegative: true }], corrects: 0 });
    expect(await (await send("preview", `${PAID}\n2026-01-18,Pay,,2.00`, { source: name })).json()).toMatchObject({ columnsChanged: false, corrected: 0, layout: { moneyOutNegative: true } });
  } finally {
    for (const sql of ["DELETE FROM inbox_sources WHERE name = ?", "DELETE FROM jobs WHERE source = ?", "DELETE FROM processed_files WHERE source = ?"]) db.run(sql, [name]);
    db.run("DELETE FROM sync_log WHERE source = 'bank'");
    const timeline = getDb();
    timeline.run("DELETE FROM events WHERE source = 'bank'");
    timeline.close();
  }
});

test("a PDF's table is chosen, imported and remembered, and one that disagrees with itself needs a second look", async () => {
  const name = "bank-pdf-api";
  const db = getAppStateDb();
  insertInboxSource(db, name, { type: "local", local: name, parser: "bank", account: name, accountName: "Everyday account", patterns: ["*.csv"] });
  const range = { from: "2026-01-01", to: "2026-01-31" };
  const main = { title: "Everyday account", opening: 10000, rows: [{ day: "2026-01-15", description: "Shop", amount: -500 }, { day: "2026-01-16", description: "Cafe", amount: -300 }] };
  const savings = { title: "Holiday savings", opening: 0, rows: [{ day: "2026-01-20", description: "Transfer", amount: 2500 }] };
  const post = (action: string, bytes: Uint8Array, fields: Record<string, string>) => {
    const body = new FormData();
    body.append("files", new File([new Uint8Array(bytes)], "example.pdf"));
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return app.request(`/api/inbox/bank/${action}`, { method: "POST", body, headers: { "Sec-Fetch-Site": "same-origin" } });
  };
  try {
    const bytes = printSeveral([main, savings], range);
    expect(await (await post("preview", bytes, { source: name })).json()).toMatchObject({ transactions: 2, columnsMatch: null, pdf: { table: "everyday account", tables: [{ key: "everyday account", transactions: 2 }, { key: "holiday savings", transactions: 1 }], differences: [] } });
    const imported = { source: name, account: "Everyday account", corrected: "0", table: "holiday savings" };
    expect((await post("import", bytes, { ...imported, added: "2" })).status).toBe(409);
    expect((await post("import", bytes, { ...imported, added: "1" })).status).toBe(200);
    expect(getInboxSourceRow(db, name)?.config.statement?.table).toBe("holiday savings");
    // What is queued is the table's own CSV, so the file is never read a second way.
    const [queued] = readdirSync(join(dir, "inbox", name));
    expect(await Bun.file(join(dir, "inbox", name, queued ?? "")).text()).toBe('"Date","Description (PDF)","Amount (GBP)","Balance (GBP)"\n"2026-01-20","Transfer","25.00","25.00"');
    expect(await (await post("preview", bytes, { source: name })).json()).toMatchObject({ transactions: 1, pdf: { table: "holiday savings" } });
    db.run("DELETE FROM jobs WHERE source = ?", [name]);

    // Closing the page stops the reading.
    const leaving = new AbortController();
    const body = new FormData();
    body.append("files", new File([new Uint8Array(bytes)], "example.pdf"));
    const left = app.request("/api/inbox/bank/preview", { method: "POST", body, headers: { "Sec-Fetch-Site": "same-origin" }, signal: leaving.signal });
    leaving.abort();
    expect((await left).status).toBe(499);

    // An empty first table still leaves the others to choose.
    const empty = await post("preview", printSeveral([{ ...main, rows: [] }, savings], range), {});
    expect(empty.status).toBe(400);
    expect(await empty.json()).toMatchObject({ table: "everyday account", tables: [{ key: "everyday account", transactions: 0 }, { key: "holiday savings", transactions: 1 }] });

    const wrong = Uint8Array.from(new TextDecoder("latin1").decode(printSeveral([main], range)).replace("(-8.00)", "(-9.00)"), (char) => char.charCodeAt(0));
    const fields = { ...imported, table: "everyday account", added: "2" };
    const { pdf: read, ...checked } = await (await post("preview", wrong, { source: name, table: "everyday account" })).json() as StatementPreview;
    expect(read).toMatchObject({ differences: [{ figure: "out", says: "£9.00", read: "£8.00", balancesAgree: true }] });
    const seen = doubts({ ...checked, pdf: read });
    expect(seen).toEqual([expect.stringContaining("holiday savings")]);
    expect((await post("import", wrong, fields)).status).toBe(409);
    expect((await post("import", wrong, { ...fields, doubts: seen[0] ?? "" })).status).toBe(200);
  } finally {
    for (const sql of ["DELETE FROM inbox_sources WHERE name = ?", "DELETE FROM jobs WHERE source = ?"]) db.run(sql, [name]);
  }
});

const POSTED = { method: "POST", headers: { "Sec-Fetch-Site": "same-origin" } };
function sendFiles(action: "preview" | "import", files: Record<string, Uint8Array | string>, fields: Record<string, string | string[]> = {}) {
  const body = new FormData();
  for (const [name, content] of Object.entries(files)) body.append("files", new File([typeof content === "string" ? content : new Uint8Array(content)], name));
  for (const [name, values] of Object.entries(fields)) for (const value of [values].flat()) body.append(name, value);
  return app.request(`/api/inbox/bank/${action}`, { ...POSTED, body });
}
const JANUARY = { from: "2026-01-01", to: "2026-01-31" };
const FEBRUARY = { from: "2026-02-01", to: "2026-02-28" };
const spent = (day: string, description: string, amount = -1000) => ({ day, description, amount });

test("accounts told apart only by their order are never joined across PDFs", async () => {
  const savings = (opening: number, day: string, description: string) => ({ title: "Savings Account", opening, rows: [spent(day, description)] });
  const january = printSeveral([savings(10000, "2026-01-10", "HOLIDAY ONE"), savings(20000, "2026-01-11", "CAR ONE")], JANUARY);
  const february = printSeveral([savings(19000, "2026-02-11", "CAR TWO"), savings(9000, "2026-02-10", "HOLIDAY TWO")], FEBRUARY);
  for (const table of [undefined, "savings account #1", "savings account #2"]) {
    const refused = await sendFiles("preview", { "january.pdf": january, "february.pdf": february }, table ? { table } : {});
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: expect.stringContaining("one at a time"), table: table ?? "savings account #1", tables: [{ key: "savings account #1" }, { key: "savings account #2" }] });
  }
  // Read one at a time, the same place can be the other account's.
  const name = "bank-pdf-order";
  const db = getAppStateDb();
  insertInboxSource(db, name, { type: "local", local: name, parser: "bank", account: name, accountName: "Holiday savings", patterns: ["*.csv"] });
  try {
    expect((await sendFiles("import", { "january.pdf": january }, { source: name, account: "Holiday savings", added: "1", corrected: "0" })).status).toBe(200);
    const next = await (await sendFiles("preview", { "february.pdf": february }, { source: name })).json();
    expect(next).toMatchObject({ sample: [{ description: "CAR TWO" }], pdf: { table: "savings account #1", otherTable: { saved: "Savings Account (1)", read: "Savings Account (1)" } } });
  } finally {
    for (const sql of ["DELETE FROM inbox_sources WHERE name = ?", "DELETE FROM jobs WHERE source = ?"]) db.run(sql, [name]);
  }
  // One of them on its own still works, and so does an account that both name.
  expect(await (await sendFiles("preview", { "january.pdf": january })).json()).toMatchObject({ transactions: 1, sample: [{ description: "HOLIDAY ONE" }] });
  const named = (day: string) => ({ title: "Everyday Account", opening: 5000, rows: [spent(day, "SHOP")] });
  const both = { "a.pdf": printSeveral([named("2026-01-05"), savings(1, "2026-01-10", "A"), savings(2, "2026-01-11", "B")], JANUARY), "b.pdf": printSeveral([savings(2, "2026-02-11", "B"), named("2026-02-05"), savings(1, "2026-02-10", "A")], FEBRUARY) };
  expect(await (await sendFiles("preview", both, { table: "everyday account" })).json()).toMatchObject({ transactions: 2, files: { used: 2 } });
});

test("PDFs with one account each are doubted when their titles name different ones", async () => {
  const one = (title: string, day: string, opening = 5000) => ({ title, opening, rows: [spent(day, "SHOP")] });
  const mixed = await (await sendFiles("preview", { "a.pdf": printSeveral([one("Everyday Account", "2026-01-05")], JANUARY), "b.pdf": printSeveral([one("Savings Account", "2026-02-05", 4000)], FEBRUARY) })).json();
  expect(mixed).toMatchObject({ transactions: 2, gaps: [], pdf: { differentTitles: ["Everyday Account", "Savings Account"] } });
  for (const titles of [["Credit Card **** 1234", "Credit Card **** 5678"], ["Current Account ****1234", "Current Account ****5678"], ["Current Account ending 2021", "Current Account ending 2022"], ["Holiday", "Rainy day"]] as const) {
    expect(await (await sendFiles("preview", { "a.pdf": printSeveral([one(titles[0], "2026-01-05")], JANUARY), "b.pdf": printSeveral([one(titles[1], "2026-02-05", 4000)], FEBRUARY) })).json()).toMatchObject({ gaps: [], pdf: { differentTitles: titles } });
  }
  const usual = await (await sendFiles("preview", { "a.pdf": printSeveral([one("Everyday Account Statement 12", "2026-01-05")], JANUARY), "b.pdf": printSeveral([one("Everyday Account Statement 13", "2026-02-05", 4000)], FEBRUARY) })).json();
  expect(usual).toMatchObject({ transactions: 2, pdf: { differentTitles: [] } });
});

test("another of a PDF's accounts is doubted for an account read from one already", async () => {
  const name = "bank-pdf-other";
  const db = getAppStateDb();
  insertInboxSource(db, name, { type: "local", local: name, parser: "bank", account: name, accountName: "Holiday savings", patterns: ["*.csv"] });
  const statement = (range: typeof JANUARY, day: string) => printSeveral([{ title: "Everyday account", opening: 10000, rows: [spent(day, "SHOP")] }, { title: "Holiday savings", opening: 0, rows: [spent(day, "TRANSFER", 2500)] }], range);
  const saved = () => getInboxSourceRow(db, name)?.config.statement?.table;
  const settled = () => db.run("DELETE FROM jobs WHERE source = ?", [name]);
  try {
    const january = { "january.pdf": statement(JANUARY, "2026-01-20") };
    // Nothing is remembered from a PDF that was left out.
    const csv = "Date,Description,Amount\n2026-01-15,Shop,-5.00\n2026-01-16,Pay,20.00";
    const fields = { source: name, account: "Holiday savings", corrected: "0" };
    expect((await sendFiles("import", { "a.csv": csv, ...january }, { ...fields, added: "2" })).status).toBe(200);
    expect(saved()).toBeUndefined();
    settled();
    const before = await (await sendFiles("preview", january, { source: name, table: "holiday savings" })).json();
    expect(before).toMatchObject({ pdf: { table: "holiday savings", otherTable: null } });
    expect((await sendFiles("import", january, { ...fields, table: "holiday savings", added: "1" })).status).toBe(200);
    settled();
    for (const files of [january, { "february.pdf": statement(FEBRUARY, "2026-02-20") }]) {
      expect(await (await sendFiles("preview", files, { source: name, table: "everyday account" })).json()).toMatchObject({ pdf: { otherTable: { saved: "Holiday savings", read: "Everyday account" } } });
      expect(await (await sendFiles("preview", files, { source: name })).json()).toMatchObject({ pdf: { table: "holiday savings", otherTable: null } });
      expect(await (await sendFiles("preview", files, { table: "everyday account" })).json()).toMatchObject({ pdf: { otherTable: null } });
    }
    // The one it was read from may not be in this PDF.
    const alone = { "a.pdf": printSeveral([{ title: "Everyday account", opening: 0, rows: [spent("2026-03-20", "SHOP")] }], { from: "2026-03-01", to: "2026-03-31" }) };
    expect(await (await sendFiles("preview", alone, { source: name, table: "everyday account" })).json()).toMatchObject({ pdf: { otherTable: { saved: "holiday savings", read: "Everyday account" } } });
  } finally {
    for (const sql of ["DELETE FROM inbox_sources WHERE name = ?", "DELETE FROM jobs WHERE source = ?"]) db.run(sql, [name]);
  }
});

test("an import with a doubt nobody has seen is refused", async () => {
  const [first, second] = ["bank-doubts", "bank-doubts-new"];
  const db = getAppStateDb();
  const add = (name: string, accountName: string) => insertInboxSource(db, name, { type: "local", local: name, parser: "bank", account: name, accountName, patterns: ["*.csv"] });
  const settled = () => db.run("DELETE FROM jobs WHERE source IN (?, ?)", [first, second]);
  const timeline = getDb();
  add(first, "Joint account");
  try {
    const files = { "january.pdf": printSeveral([{ title: "Everyday account", opening: 10000, rows: [spent("2026-01-20", "SHOP"), spent("2026-01-21", "CAFE")] }, { title: "Holiday savings", opening: 0, rows: [spent("2026-01-22", "TRANSFER", 2500)] }], JANUARY) };
    const look = async (fields: Record<string, string>) => await (await sendFiles("preview", files, fields)).json() as StatementPreview;
    const put = (source: string, account: string, table: string, preview: StatementPreview) =>
      sendFiles("import", files, { source, account, table, added: String(preview.added), corrected: String(preview.corrected), doubts: doubts(preview) });
    // Both are checked before either is imported.
    const [everyday, savings] = [await look({ source: first, table: "everyday account" }), await look({ source: first, table: "holiday savings" })];
    expect([doubts(everyday), doubts(savings)]).toEqual([[], []]);
    expect((await put(first, "Joint account", "holiday savings", savings)).status).toBe(200);
    settled();
    const refused = await put(first, "Joint account", "everyday account", everyday);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("Check them again");
    expect(getInboxSourceRow(db, first)?.config.statement?.table).toBe("holiday savings");
    expect((await put(first, "Joint account", "everyday account", await look({ source: first, table: "everyday account" }))).status).toBe(200);
    settled();

    // An account made after the preview was checked has the doubts that were shown without one, and no others.
    const insert = timeline.prepare("INSERT INTO events (source, source_id, source_account, type, timestamp, title, raw_data) VALUES ('bank', ?, ?, 'transaction', ?, ?, ?)");
    const unowned = await look({ table: "everyday account" });
    expect(doubts(unowned)).toEqual([]);
    const { layout } = everyday;
    for (const [day, description, amount, balance] of [["2026-01-20", "SHOP", "-10.00", "90.00"], ["2026-01-21", "CAFE", "-10.00", "80.00"]] as const) {
      insert.run(`${day}-x`, first, `${day}T12:00:00.000Z`, description, JSON.stringify({ row: Object.fromEntries(layout.columns.map((name, index) => [name, [day, description, amount, balance][index]])), transaction: { day, time: null, amount: Number(amount) * 10_000, currency: "GBP", description, party: null, balance: Number(balance) * 10_000 } }));
    }
    const doubted = await look({ table: "everyday account" });
    expect(doubts(doubted)).toEqual([expect.stringContaining("Joint account")]);
    add(second, "Everyday account");
    expect((await put(second, "Everyday account", "everyday account", unowned)).status).toBe(409);
    expect((await put(second, "Everyday account", "everyday account", doubted)).status).toBe(200);
  } finally {
    settled();
    db.run("DELETE FROM inbox_sources WHERE name IN (?, ?)", [first, second]);
    timeline.run("DELETE FROM events WHERE source = 'bank'");
    timeline.close();
  }
});

test("refuses an import that still needs an answer", async () => {
  expect((await send("import", CLEAN)).status).toBe(400);
  expect((await send("import", CLEAN, { source: "nowhere" })).status).toBe(404);
  const renamed = await send("import", CLEAN, { source: SOURCE, account: "Old name" });
  expect(renamed.status).toBe(409);
  expect((await renamed.json()).error).toContain('now called "Everyday account"');
  expect((await send("import", CLEAN.replaceAll("2026-01-1", "2026-13-1"), { source: SOURCE })).status).toBe(400);
  expect((await send("import", "Date,Description,Amount\n01/02/2026,Shop,-5.00", { source: SOURCE })).status).toBe(409);
  const gap = await send("import", GAP, { source: SOURCE });
  expect(gap.status).toBe(409);
  expect((await gap.json()).error).toContain("Check them again");
  expect((await send("preview", CLEAN, { layout: '{"columns":[]}' })).status).toBe(400);
});
