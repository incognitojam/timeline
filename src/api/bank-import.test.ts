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
import type { StatementPreview } from "../platforms/bank/shared/statement";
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
    expect((await send("import", other, { source: name, account: "Joint account", layout: JSON.stringify(preview.layout), added: "1" })).status).toBe(200);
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
  expect((await gap.json()).error).toContain("doesn't add up");
  expect((await send("preview", CLEAN, { layout: '{"columns":[]}' })).status).toBe(400);
});
