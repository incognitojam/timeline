import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { readFiles, type StatementFile, type StatementSet } from "./files";
import { importStatement, statementHash } from "./parser";
import { type OpenedFiles, openFiles } from "./pdf";
import { makePdf, type PrintedAccount, type PrintOptions, printDaily, printSeveral, printSigned, printYearless } from "./pdf-fixtures";
import { describeStatement } from "./preview";
import { checkStated } from "./stated";
import { MAX_STATEMENT_BYTES, type StatementSettings } from "./shared/statement";

const RANGE = { from: "2025-12-20", to: "2026-01-19" };
const rows = [
  { day: "2025-12-29", description: "CORNER SHOP", amount: -1240 },
  { day: "2025-12-29", description: "EXAMPLE LTD SALARY PAYMENT DECEMBER", reference: "PAY 12.50", amount: 164000 },
  { day: "2025-12-31", description: "NOODLE BAR EXAMPLETOWN GB 25.00", amount: -2500 },
  { day: "2026-01-01", description: "ALICE EXAMPLE", reference: "RENT", amount: -190000 },
  { day: "2026-01-02", description: "CITY BUSES", amount: -175 },
];
const account = (overrides: Partial<PrintedAccount> = {}): PrintedAccount => ({ title: "Everyday account", opening: 10000, rows, ...overrides });
const LAYOUTS = { yearless: printYearless, daily: printDaily, signed: printSigned, several: (one: PrintedAccount, options: PrintOptions) => printSeveral([one], options) };
const layouts = Object.entries(LAYOUTS);

async function open(bytes: Uint8Array, table?: string): Promise<{ set: StatementSet; file: StatementFile; opened: OpenedFiles }> {
  const opened = await openFiles([{ name: "a.pdf", bytes }], table);
  const [file] = opened.files;
  if (!file) throw new Error("No file");
  return { set: readFiles([file], null, null), file, opened };
}

const edited = (bytes: Uint8Array, edit: (text: string) => string) => Uint8Array.from(edit(new TextDecoder("latin1").decode(bytes)), (char) => char.charCodeAt(0));

/** Headings for a table printed by hand, and a row for it. */
const heads = (y = 100) => [{ x: 50, y, text: "Date" }, { x: 130, y, text: "Description" }, { x: 400, y, text: "Amount", right: true }, { x: 545, y, text: "Balance", right: true }];
const row = (y: number, day: string, text: string, amount: string, balance = "", at = 400) => [
  ...(day ? [{ x: 50, y, text: day }] : []), { x: 130, y, text }, ...(amount ? [{ x: at, y, text: amount, right: true }] : []), ...(balance ? [{ x: 545, y, text: balance, right: true }] : []),
];

const SCAN = { scanned: [] };
const described = async (bytes: Uint8Array, table?: string) => (await open(bytes, table)).set.reading?.settled.map(({ transaction: { day, description, amount } }) => `${day} ${description} ${amount / 10_000}`);

function checked({ set, file }: { set: StatementSet; file: StatementFile }) {
  if (!set.reading || !file.pdf) throw new Error("Nothing read");
  return checkStated(set.reading, 0, file.pdf.stated);
}

const brief = ({ reading }: StatementSet) => reading?.settled.map(({ transaction }) => ({ day: transaction.day, amount: transaction.amount / 100 }));
const truth = (list: readonly { day: string; amount: number }[]) => list.map(({ day, amount }) => ({ day, amount }));

describe.each(layouts)("a %s statement", (name, print) => {
  test("is read in full, across New Year and into an overdraft, and agrees with its own figures", async () => {
    const { set, file } = await open(print(account(), RANGE));
    expect(brief(set)).toEqual(truth(rows));
    expect(set.reading).toMatchObject({ rejected: [], questions: [], gaps: [], balance: { status: "ok" } });
    const descriptions = set.reading?.settled.map(({ transaction }) => transaction.description) ?? [];
    rows.forEach(({ description, reference = "" }, index) => {
      expect(descriptions[index]).toContain(description);
      expect(descriptions[index]).toContain(reference);
    });
    if (!set.reading || !file.pdf) throw new Error("Nothing read");
    expect(checkStated(set.reading, 0, file.pdf.stated)).toMatchObject({ confirmed: true, differences: [] });
  });

  test("goes on over a page break inside a day, however its text is placed", async () => {
    const many = Array.from({ length: 90 }, (_, index) => ({ day: `2026-01-${String(1 + Math.floor(index / 30)).padStart(2, "0")}`, description: `SHOP ${index} EXAMPLETOWN GB`, amount: index % 7 === 0 ? 5000 : -100 - index }));
    const { set } = await open(print(account({ rows: many }), { ...RANGE, words: true, shift: 12, sideways: "12/03/2026 FORM 25.00" }));
    expect(brief(set)).toEqual(truth(many));
    expect(brief((await open(print(account({ rows: many }), { ...RANGE, turned: true }))).set)).toEqual(truth(many));
    expect(new Set(set.used[0]?.pdf?.pages).size).toBeGreaterThan(1);
  });

  test("keeps each amount in its column when money only went one way", async () => {
    for (const sign of [1, -1]) {
      const oneWay = rows.map((row) => ({ ...row, amount: Math.abs(row.amount) * sign }));
      const { set } = await open(print(account({ rows: oneWay, opening: 500000 }), RANGE));
      expect(brief(set)).toEqual(truth(oneWay));
      expect(set.reading?.questions).toEqual([]);
    }
  });

  test("without transactions has none", async () => {
    const { set } = await open(print(account({ rows: [] }), RANGE));
    expect(set).toMatchObject({ empty: ["a.pdf"], unusable: [], reading: null });
  });

  test("is noticed when a figure disagrees with it", async () => {
    const bytes = print(account(), RANGE);
    const text = new TextDecoder("latin1").decode(bytes);
    // The first payment's amount alone, not the balance after it.
    const changed = Uint8Array.from(text.replace("12.40)", "13.40)"), (char) => char.charCodeAt(0));
    expect(changed).not.toEqual(bytes);
    const { set, file } = await open(changed);
    if (!set.reading || !file.pdf) throw new Error("Nothing read");
    expect(checkStated(set.reading, 0, file.pdf.stated).differences.length).toBeGreaterThan(0);
  });
});

test("statements for several months are one table, whatever dates are printed over it", async () => {
  const months = [["2025-12-01", "2025-12-31"], ["2026-01-01", "2026-01-31"]] as const;
  const opened = await openFiles(months.map(([from, to], index) => ({ name: `${index}.pdf`, bytes: printYearless(account({ rows: rows.filter(({ day }) => day >= from && day <= to), opening: index === 0 ? 10000 : 170260 }), { from, to }) })));
  const set = readFiles(opened.files, null, null);
  if (!set.reading) throw new Error("Nothing read");
  expect(brief(set)).toEqual(truth(rows));
  expect(describeStatement({ ...set, ...opened, reading: set.reading }, [], null, "UTC").pdf).toMatchObject({ table: null, tables: [], differences: [], unconfirmed: [] });
});

test("a printed total alone can be wrong, when the balance after every row says so", async () => {
  const check = async (bytes: Uint8Array, edit: (text: string) => string) => checked(await open(edited(bytes, edit)));
  const total = (text: string) => text.replace("(-1,939.15)", "(-1,940.15)");
  expect(await check(printSeveral([account()], RANGE), total)).toMatchObject({ balancesAgree: true, differences: [{ figure: "out" }] });
  // A row that can't be read, or balances on only some rows, could hide one that is missing.
  expect(await check(printSeveral([account()], RANGE), (text) => total(text).replace("(-25.00)", "(-25.0x)"))).toMatchObject({ balancesAgree: false });
  expect(await check(printDaily(account(), RANGE), (text) => text.replace("(\\2431,939.15)", "(\\2431,940.15)"))).toMatchObject({ balancesAgree: false, differences: [{ figure: "out" }] });
});

describe("several tables", () => {
  const savings = { title: "Holiday savings", opening: 0, rows: [{ day: "2026-01-01", description: "Transfer from Everyday account", amount: 190000 }, { day: "2026-01-05", description: "Interest", amount: 12 }] };
  const quiet = { title: "Bills", opening: 2500, rows: [] };

  const several = [account(), savings, quiet];
  const [everyday, holiday] = ["everyday account", "holiday savings"];

  test("are read one at a time, the first unless another is asked for, and never added together", async () => {
    const ways: PrintOptions[] = [RANGE, { ...RANGE, silent: true }, { ...RANGE, newestFirst: true }];
    for (const options of ways) {
      const bytes = printSeveral(several, options);
      const main = await open(bytes);
      expect(brief(main.set)).toEqual(truth(options.newestFirst ? [...rows].reverse() : rows));
      expect(main.opened).toMatchObject({ table: everyday, tables: [{ key: everyday, transactions: 5 }, { key: holiday, title: "Holiday savings", transactions: 2 }, { key: "bills", transactions: 0 }] });
      expect(main.set.reading?.balance).toEqual({ status: "ok" });
      const other = await open(bytes, holiday);
      expect(other.opened.table).toBe(holiday);
      // Money in alone, with no sign and no total, could be spending on a card.
      if (options.silent) expect(other.set.reading?.questions).toMatchObject([{ id: "sign" }]);
      else expect(brief(other.set)?.map(({ amount }) => amount).sort()).toEqual([12, 190000]);
      expect((await open(bytes, "car savings")).file.refused).toContain("doesn’t have the table");
    }
  });

  test("are known by name, wherever they are printed", async () => {
    const [usual, swapped, alone] = [printSeveral([account(), savings], RANGE), printSeveral([savings, account()], RANGE), printSeveral([savings], RANGE)];
    expect(brief((await open(swapped, everyday)).set)).toEqual(truth(rows));
    expect(brief((await open(swapped, holiday)).set)).toHaveLength(2);
    // Chosen together, the first PDF's first table is read from each, and one with only another table is left out.
    const together = await openFiles([usual, swapped, alone].map((bytes, index) => ({ name: `${index}.pdf`, bytes })));
    expect(together.files.map(({ refused }) => refused)).toEqual([undefined, undefined, expect.stringContaining("doesn’t have the table")]);
    expect(brief(readFiles(together.files, null, null))).toEqual(truth([...rows, ...rows]));
    // A PDF with one table is no exception once an account has its own, and that table can be chosen instead.
    const other = (await open(alone, everyday)).opened;
    expect(other).toMatchObject({ files: [{ refused: expect.stringContaining("doesn’t have the table") }], table: null, tables: [{ key: holiday, transactions: 2 }] });
    expect((await open(printSeveral([account()], RANGE), everyday)).opened).toMatchObject({ table: everyday, tables: [] });
  });

  test("stay apart on pages of their own, unless the balance is seen to go on", async () => {
    const page = (title: string, lines: [string, string, string, string][]) => [{ x: 50, y: 80, text: title, size: 14 }, ...heads(), ...lines.flatMap((line, index) => row(120 + index * 20, ...line))];
    const first = page("Everyday account", [["1 January 2026", "SHOP", "-£5.00", "£95.00"], ["2 January 2026", "CAFE", "-£3.00", "£92.00"]]);
    expect((await open(makePdf([first, page("Savings", [["3 January 2026", "TRANSFER", "+£7.00", ""], ["4 January 2026", "INTEREST", "+£1.00", "£508.00"]])]))).opened.tables).toHaveLength(2);
    const more = await open(makePdf([first, page("More transactions", [["3 January 2026", "PAY", "+£7.00", ""], ["4 January 2026", "BUS", "-£1.00", "£98.00"]])]));
    expect(more.opened.tables).toEqual([]);
    expect(brief(more.set)).toHaveLength(4);
    // An account that starts from nothing follows on from any that ended with nothing.
    for (const before of [[], [["1 January 2026", "TRANSFER", "+£5.00", "£5.00"]]] as [string, string, string, string][][]) {
      const spent = page("Holiday", [...before, ["2 January 2026", "TRANSFER", "-£5.00", "£0.00"]]);
      expect((await open(makePdf([spent, page("Car", [["3 January 2026", "TRANSFER", "+£5.00", "£5.00"], ["4 January 2026", "TRANSFER", "+£1.00", "£6.00"]])]))).opened.tables).toHaveLength(2);
    }
    // Newest first, the balance goes on the other way.
    const newest = page("Everyday account", [["4 January 2026", "BUS", "-£1.00", "£91.00"], ["3 January 2026", "CAFE", "-£3.00", "£92.00"]]);
    expect((await open(makePdf([newest, page("More transactions", [["2 January 2026", "SHOP", "-£5.00", "£95.00"], ["1 January 2026", "PAY", "+£7.00", "£100.00"]])]))).opened.tables).toEqual([]);
    // A title can differ by its number alone, and be no larger than the headings.
    for (const [one, other, size] of [["Savings 1234", "Savings 5678", 14], ["Current", "Savings", 9]] as const) {
      const [a, b] = [one, other].map((title, index) => page(title, [["1 January 2026", "TRANSFER", "+£5.00", index === 0 ? "£95.00" : ""], ["2 January 2026", "TRANSFER", "+£3.00", index === 0 ? "£98.00" : ""]])
        .map((print) => (print.text === title ? { ...print, size } : print)));
      expect((await open(makePdf([a ?? [], b ?? []]))).opened.tables).toHaveLength(2);
    }
    // Where no balances are printed, a page's number over the headings doesn't make it another account's.
    const plain = (title: string, day: string) => [{ x: 50, y: 80, text: title }, ...heads().slice(0, 3), ...row(120, day, "SHOP", "-£5.00")];
    expect(brief((await open(makePdf([plain("Your transactions", "1 January 2026"), plain("Page 2 of 2", "2 January 2026")]))).set)).toHaveLength(2);
  });

  test("stay apart on one page under their own titles, even when the balance seems to go on", async () => {
    const page = [{ x: 50, y: 80, text: "Everyday account", size: 14 }, ...heads(), ...row(120, "1 January 2026", "SHOP", "-£5.00", "£95.00"), ...row(140, "2 January 2026", "Paid in", "£5.00", "£100.00"),
      { x: 50, y: 200, text: "Savings", size: 14 }, ...heads(220), ...row(240, "3 January 2026", "TRANSFER", "£7.00", "£107.00")];
    // A dated row is part of its table, even when it is described as a total would be.
    expect((await open(makePdf([page]))).opened.tables).toMatchObject([{ key: "everyday account", transactions: 2 }, { key: "savings", transactions: 1 }]);
  });

  test("each count a scan between them, unless a balance is printed for that end", async () => {
    const page = (title: string, day: string, balances: string[] = []) => [{ x: 50, y: 60, text: title, size: 14 }, ...balances.map((text, index) => ({ x: 50, y: 74 + index * 12, text })), ...heads(), ...row(120, day, "SHOP", "-£5.00", "£95.00"), ...row(140, day, "CAFE", "-£3.00", "£92.00")];
    const unread = async (first: string[], second: string[]) => {
      const bytes = makePdf([page("Everyday", "2 January 2026", first), SCAN, page("Savings", "3 January 2026", second)]);
      return Promise.all(["everyday", "savings"].map(async (table) => (await open(bytes, table)).set.reading?.rejected.length));
    };
    expect(await unread([], [])).toEqual([1, 1]);
    expect(await unread(["Closing balance £92.00"], [])).toEqual([0, 1]);
    expect(await unread([], ["Opening balance £100.00"])).toEqual([1, 0]);
  });

  test("take the year from what is printed over their own", async () => {
    const page = (title: string, year: number) => [{ x: 50, y: 50, text: title, size: 14 }, { x: 50, y: 70, text: `1 January ${year} to 31 January ${year}` }, ...heads(), ...row(120, "3 Jan", "SHOP", "-£5.00", "£95.00"), ...row(140, "5 Jan", "CAFE", "-£3.00", "£92.00")];
    const bytes = makePdf([page("Everyday", 2025), page("Savings", 2026)]);
    expect((await described(bytes, "everyday"))?.map((text) => text.slice(0, 10))).toEqual(["2025-01-03", "2025-01-05"]);
    expect((await described(bytes, "savings"))?.map((text) => text.slice(0, 10))).toEqual(["2026-01-03", "2026-01-05"]);
  });

  test("stay apart when nothing tells which way they are listed, or the same period is over both", async () => {
    const one = (title: string, amount: string, balance: string, more: ReturnType<typeof row> = []) => [{ x: 50, y: 40, text: title }, { x: 50, y: 60, text: "1 January 2026 to 31 January 2026" }, ...heads(), ...row(120, "3 January 2026", "TRANSFER", amount, balance), ...more];
    expect((await open(makePdf([one("Holiday", "-£5.00", "£0.00"), one("Car", "£5.00", "£5.00")]))).opened.tables).toMatchObject([{ key: "holiday" }, { key: "car" }]);
    const current = one("Current", "-£5.00", "£95.00", row(140, "4 January 2026", "SHOP", "-£3.00", "£92.00"));
    expect((await open(makePdf([current, one("Savings", "£3.00", "")]))).opened.tables).toMatchObject([{ key: "current" }, { key: "savings" }]);
    // A page's number is no title, however it is written.
    for (const number of ["Page 2/2", "Page 2 of 2", "Sheet 2"]) {
      const { opened, set } = await open(makePdf([current, [{ x: 50, y: 60, text: number }, ...heads(), ...row(120, "", "BUS", "-£2.00")]]));
      expect(opened.tables).toEqual([]);
      expect(brief(set)?.at(-1)).toEqual({ day: "2026-01-04", amount: -200 });
    }
    // A part that carries on keeps the day it began in.
    const more = await open(makePdf([current, [{ x: 50, y: 60, text: "More transactions" }, ...heads(), ...row(120, "", "BUS", "-£2.00", "£90.00")]]));
    expect(more.set.reading?.rejected).toEqual([]);
    expect(brief(more.set)?.at(-1)).toEqual({ day: "2026-01-04", amount: -200 });
  });

  test("with one title are told apart by the line under it, or else only by their order", async () => {
    const page = (detail: string) => [{ x: 50, y: 60, text: "Savings statement", size: 14 }, { x: 50, y: 80, text: detail }, ...heads(), ...row(120, "1 January 2026", "TRANSFER", "£5.00", "£95.00")];
    const [holiday, car] = [page("Holiday"), page("Car, January 2026")];
    expect((await open(makePdf([holiday, car]))).opened.tables).toMatchObject([{ key: "savings statement / holiday" }, { key: "savings statement / car", title: "Savings statement Car, January 2026" }]);
    // A place in the list is no more of a name than the order is.
    const numbered = (detail: string, pounds: number) => [{ x: 50, y: 60, text: "Savings statement", size: 14 }, { x: 50, y: 80, text: detail }, ...heads(), ...row(120, "1 January 2026", "TRANSFER", "-£5.00", `£${pounds}5.00`)];
    for (const [one, two] of [["Account 1 of 2", "Account 2 of 2"], ["Account 1", "Account 2"]] as const) {
      expect((await open(makePdf([numbered(one, 1), numbered(two, 2)]))).opened.tables.map(({ key }) => key)).toEqual(["savings statement #1", "savings statement #2"]);
    }
    expect((await open(makePdf([numbered("Holiday account 1 of 2", 1), numbered("Car account 2 of 2", 2)]))).opened.tables.map(({ key }) => key)).toEqual(["savings statement / holiday account", "savings statement / car account"]);
    expect((await open(printSeveral([{ ...savings, title: "Savings 1 of 2" }, { ...savings, title: "Savings 2 of 2", opening: 700 }], RANGE))).opened.tables.map(({ key }) => key)).toEqual(["savings #1", "savings #2"]);
    // A title and the line under another are never the same name, in this statement or the next.
    const signed = (title: string, detail: string, pounds: number) => [{ x: 50, y: 60, text: title, size: 14 }, { x: 50, y: 80, text: detail }, ...heads(), ...row(120, "1 January 2026", `FIRST ${detail}`, "-£5.00", `£${pounds}5.00`), ...row(140, "2 January 2026", `SECOND ${detail}`, "+£3.00", `£${pounds}8.00`)];
    const bytes = makePdf([signed("Savings statement", "Holiday", 1), signed("Savings statement", "Car", 2), signed("Savings statement Holiday", "Travel", 3)]);
    const { tables } = (await open(bytes)).opened;
    expect(new Set(tables.map(({ key }) => key)).size).toBe(3);
    for (const [index, detail] of ["Holiday", "Car", "Travel"].entries()) {
      expect(tables[index]?.transactions).toBe(2);
      expect(await described(bytes, tables[index]?.key)).toEqual([`2026-01-01 FIRST ${detail} -5`, `2026-01-02 SECOND ${detail} 3`]);
    }
    expect((await open(printSeveral([savings, { ...savings, opening: 700 }], RANGE))).opened.tables).toMatchObject([{ key: "holiday savings #1", title: "Holiday savings (1)" }, { key: "holiday savings #2" }]);
  });
});

test("a dated line with an amount under no heading, or below the closing balance, is counted as unreadable", async () => {
  const { set } = await open(makePdf([[
    ...heads(), ...row(120, "1 January 2026", "CORNER SHOP", "-£5.00", "£95.00"), ...row(140, "2 January 2026", "CITY BUSES", "-£1.75", "", 475), ...row(160, "3 January 2026", "NOODLE BAR", "-£3.00", "£90.25"),
    { x: 130, y: 180, text: "Closing balance" }, { x: 545, y: 180, text: "£90.25", right: true }, ...row(220, "9 January 2026", "UPCOMING PAYMENT", "-£9.00"),
  ]]));
  expect(brief(set)).toEqual([{ day: "2026-01-01", amount: -500 }, { day: "2026-01-03", amount: -300 }]);
  expect(set.reading?.rejected).toHaveLength(2);
});

test("what could be part of a table on a page without headings or text is counted", async () => {
  const first = [...heads(), ...row(120, "1 January 2026", "CORNER SHOP", "-£5.00", "£95.00")];
  const last = [...heads(), ...row(120, "3 January 2026", "NOODLE BAR", "-£3.00", "£90.25")];
  const closing = [...last, { x: 130, y: 140, text: "Closing balance" }, { x: 545, y: 140, text: "£90.25", right: true }];
  const rejected = async (...pages: Parameters<typeof makePdf>[0]) => {
    const { set, opened } = await open(makePdf(pages));
    return describeStatement({ ...set, ...opened, reading: set.reading ?? expect.unreachable() }, [], null, "UTC").rejected.reasons.flatMap(({ places }) => places);
  };
  expect(await rejected(first, last)).toEqual([]);
  expect(await rejected(first, row(120, "", "CITY BUSES", "-£1.75", "£93.25"), last)).toEqual(["page 2"]);
  expect(await rejected(first, [...row(120, "2 January 2026", "CITY BUSES", "-£1:75"), { x: 50, y: 160, text: "Rates from 2 January 2026" }, { x: 50, y: 180, text: "£1,000.00" }], last)).toEqual(["page 2"]);
  // However far the page is to the side, or when another account's table is what comes next.
  expect(await rejected(first, row(120, "", "CITY BUSES", "-£1.75", "£93.25").map((print) => ({ ...print, x: print.x + 12 })), last)).toEqual(["page 2"]);
  expect(await rejected(first, row(120, "", "CITY BUSES", "-£1.75", "£93.25").map((print) => ({ ...print, x: print.x + 20 })), last)).toEqual(["page 2"]);
  // Nor over the same headings again.
  expect(await rejected(first, [...row(60, "2 January 2026", "CITY BUSES", "-£1.75", "£93.25"), ...last])).toEqual(["page 2"]);
  const savings = [{ x: 50, y: 160, text: "Savings", size: 14 }, ...heads(200), ...row(220, "3 January 2026", "TRANSFER", "£7.00", "£507.00")];
  expect(await rejected(first, [...row(60, "2 January 2026", "CITY BUSES", "-£1.75", "£93.25"), ...savings])).toEqual(["page 2"]);
  expect(await rejected(first, [{ x: 50, y: 60, text: "1 January 2026 to 31 January 2026" }, { x: 400, y: 60, text: "£600.25", right: true }, ...savings])).toEqual([]);
  // A scan in the middle hides something. One at the end may be an advertisement, unless nothing says the table had ended.
  expect(await rejected(first, SCAN, last)).toEqual(["page 2"]);
  expect(await rejected(first, { scanned: [{ x: 500, y: 800, text: "Page 2" }] }, last)).toEqual(["page 2"]);
  expect(await rejected(first, { scanned: last })).toEqual([]);
  expect(await rejected(first, [], last)).toEqual([]);
  expect(await rejected(SCAN, first, last, SCAN)).toEqual(["page 1", "page 4"]);
  expect(await rejected(first, closing, SCAN)).toEqual([]);
});

test("amounts are read in every way they are written, and dates a sort code can't settle", async () => {
  const page = [{ x: 50, y: 50, text: "Sort code 10-20-30" }, { x: 50, y: 70, text: "1 February 2026 to 28 February 2026" }, ...heads(),
    ...row(120, "01/02/2026", "RENT", "-1 234.00", "8 766.00"), ...row(140, "02/02/2026", "LUNCH", "(10.00)", "8 756.00"), ...row(160, "03/02/2026", "PAY", "2 000.50", "10 756.50"),
    ...row(180, "04/02/2026", "SHOP", "40.00-", "10 716.50"), ...row(200, "05/02/2026", "BUS", "1.75 £-", "10 714.75 £")];
  for (const words of [false, true]) {
    const { set } = await open(makePdf([page], { words }));
    expect(brief(set)).toEqual(truth([-123400, -1000, 200050, -4000, -175].map((amount, index) => ({ day: `2026-02-0${index + 1}`, amount }))));
    expect(set.reading?.balance).toEqual({ status: "ok" });
  }
  const marks = await open(makePdf([[...heads(), ...row(120, "1 January 2026", "SHOP", "5.00 dr", "95.00 cr"), ...row(140, "2 January 2026", "PAY", "7.00cr", "102.00 cr")]]));
  expect(brief(marks.set)?.map(({ amount }) => amount)).toEqual([-500, 700]);
});

test("a date is given the year that puts it inside the period, even at the end of a long one", async () => {
  const year = { from: "2025-06-01", to: "2026-05-31" };
  const list = [{ day: "2025-06-01", description: "SHOP", amount: -500 }, { day: "2026-05-31", description: "SHOP", amount: -600 }];
  expect(brief((await open(printYearless(account({ rows: list }), year))).set)).toEqual(truth(list));
  // The date over the table says more than when some rates applied, and those alone say nothing.
  const page = [{ x: 50, y: 60, text: "Account opened 3 March 2015" }, { x: 50, y: 80, text: "Printed on 31 January 2026" }, ...heads(), ...row(120, "5 Jan", "SHOP", "-£5.00", "£95.00"),
    { x: 50, y: 700, text: "Rates from 1 January 2020 to 31 December 2020" }];
  const read = await open(makePdf([page]));
  expect(brief(read.set)).toEqual([{ day: "2026-01-05", amount: -500 }]);
  // The account could have been opened that January too.
  expect(read.file.pdf?.unclearYear).toBe(true);
  const [opened, printed] = page;
  expect((await open(makePdf([page.filter((print) => print !== opened)]))).file.pdf?.unclearYear).toBe(false);
  const rates = await open(makePdf([[{ x: 50, y: 60, text: "Interest rate effective 31 January 2025" }, ...page.filter((print) => print !== opened && print !== printed)]]));
  expect(rates.set.reading?.rejected ?? rates.set.unusable).toHaveLength(1);
  // Nor does either count when the statement gives its period, if only on its cover.
  const cover = [{ x: 50, y: 60, text: "Statement for 1 January 2026 to 31 January 2026" }];
  expect((await open(makePdf([cover, page]))).file.pdf?.unclearYear).toBe(false);
});

test("a date belongs to the amount after it, and text to the amount it is printed with", async () => {
  // One amount on the line below its date, among evenly spaced lines.
  const lines = Array.from({ length: 12 }, (_, index) => row(120 + index * 14, `${index + 1} January 2026`, `SHOP ${index}`, "-£5.00"));
  expect(await described(makePdf([[...heads(), ...lines.flat(), ...row(288, "20 January 2026", "CITY BUSES", ""), ...row(302, "", "EXAMPLETOWN", "-£1.75"), ...row(316, "21 January 2026", "CAFE", "-£3.00")]])))
    .toEqual(expect.arrayContaining(["2026-01-12 SHOP 11 -5", "2026-01-20 CITY BUSES EXAMPLETOWN -1.75", "2026-01-21 CAFE -3"]));
  // The date once a day, with each amount on its description's first line.
  expect(await described(makePdf([[...heads(), ...row(120, "1 January 2026", "CORNER SHOP", "-£5.00"), ...row(131, "", "EXAMPLETOWN", ""), ...row(151, "", "CITY BUSES", "-£1.75"), ...row(162, "", "SINGLE", ""),
    ...row(182, "2 January 2026", "CAFE", "-£3.00"), ...row(193, "", "NOODLES", ""), ...row(213, "", "RENT", "-£9.00")]])))
    .toEqual(["2026-01-01 CORNER SHOP EXAMPLETOWN -5", "2026-01-01 CITY BUSES SINGLE -1.75", "2026-01-02 CAFE NOODLES -3", "2026-01-02 RENT -9"]);
  // On one day alone, only the space between the lines says so.
  expect(await described(makePdf([[...heads(), ...row(120, "1 January 2026", "SHOP", "-£5.00"), ...row(131, "", "ACME", ""), ...row(151, "", "COFFEE", "-£3.00"), ...row(162, "", "NEWTOWN", ""), ...row(182, "", "BUS", "-£2.00")]])))
    .toEqual(["2026-01-01 SHOP ACME -5", "2026-01-01 COFFEE NEWTOWN -3", "2026-01-01 BUS -2"]);
  // A date on a line of its own, and one at the foot of a page, which is no transaction's.
  const alone = [...heads(), ...row(120, "2 January 2026", "SHOP", "-£5.00", "£95.00"), { x: 50, y: 140, text: "3 January 2026" }, ...row(151, "", "CAFE", "-£2.00", "£93.00"), { x: 50, y: 770, text: "31 January 2026" }, { x: 130, y: 785, text: "Page 1 of 2" }];
  expect(await described(makePdf([alone, [...heads(), ...row(120, "", "BUS", "-£1.00", "£92.00")]]))).toEqual(["2026-01-02 SHOP -5", "2026-01-03 CAFE -2", "2026-01-03 BUS -1"]);
});

test("a date on its own line or run into the text is never dropped, and says nothing about which text goes with which amount", async () => {
  expect(await described(makePdf([[...heads(), { x: 50, y: 110, text: "1 January 2026" }, ...row(120, "", "SHOP", "-£5.00"), ...row(130, "", "REF 123", ""), ...row(150, "", "BUS", "-£2.00")]])))
    .toEqual(["2026-01-01 SHOP REF 123 -5", "2026-01-01 BUS -2"]);
  const close = [{ x: 50, y: 100, text: "Date" }, { x: 130, y: 100, text: "Description" }, { x: 400, y: 100, text: "Amount", right: true }];
  expect(await described(makePdf([[...close, ...row(120, "17 November 2025", "BUS", "-£2.00"), { x: 53, y: 140, text: "18 November 2025" }, ...row(140, "", "TRANSFER", ""), ...row(151, "", "REF 123", "£5.00"), ...row(171, "19 November 2025", "CAFE", "-£1.00")]])))
    .toEqual(["2025-11-17 BUS -2", "2025-11-18 TRANSFER REF 123 5", "2025-11-19 CAFE -1"]);
});

test("a row with an amount and a balance is a transaction, even when it has no date and is called what a total would be", async () => {
  expect(await described(makePdf([[...heads(), ...row(120, "1 January 2026", "SHOP", "-£5.00", "£95.00"), ...row(140, "2 January 2026", "CAFE", "-£3.00", "£92.00"), ...row(160, "", "Paid in", "+£10.00", "£102.00")]])))
    .toEqual(["2026-01-01 SHOP -5", "2026-01-02 CAFE -3", "2026-01-02 Paid in 10"]);
  // It is no total to hold the others against.
  const credits = await open(makePdf([[...heads(), ...row(120, "1 January 2026", "PAY", "+£3.00", "£98.00"), ...row(140, "", "Paid in", "+£10.00", "£108.00")]]));
  expect(checked(credits)).toMatchObject({ confirmed: true, differences: [] });
  // Nor is the first on a page of its own, or one called a total that isn't.
  const first = [{ x: 50, y: 60, text: "Current", size: 14 }, { x: 50, y: 80, text: "Interest rate 1.25%" }, ...heads(), ...row(120, "1 January 2026", "SHOP", "-£5.00", "£95.00")];
  for (const over of ["Current", "More transactions"]) {
    expect((await described(makePdf([first, [{ x: 50, y: 60, text: over, size: 14 }, ...heads(), ...row(120, "", "Paid in", "+£10.00", "£105.00"), ...row(140, "", "Total", "£5.00", "£105.00")]])))).toEqual(["2026-01-01 SHOP -5", "2026-01-01 Paid in 10"]);
  }
  const fuel = (last: string) => described(makePdf([[...heads(), ...row(120, "1 January 2026", "PAY", "+£9.00"), ...row(140, "", "SHOP", "-£5.00"), ...row(160, "", "Total", last)]]));
  expect(await fuel("-£7.00")).toEqual(["2026-01-01 PAY 9", "2026-01-01 SHOP -5", "2026-01-01 Total -7"]);
  expect(await fuel("£4.00")).toEqual(["2026-01-01 PAY 9", "2026-01-01 SHOP -5"]);
  // A total leaves the balance where it was, and one way's total proves nothing about the other's.
  const total = await open(makePdf([[{ x: 50, y: 40, text: "Money in £10.00" }, ...heads(), ...row(120, "1 January 2026", "PAY", "+£10.00"), ...row(140, "2 January 2026", "RENT", "-£15.00"), ...row(160, "3 January 2026", "BUS", "-£2.00"), ...row(180, "", "Total", "-£7.00", "£93.00")]]));
  expect(brief(total.set)?.map(({ amount }) => amount)).toEqual([1000, -1500, -200]);
  expect(checked(total)).toMatchObject({ confirmed: false, differences: [] });
});

test("a balance that moved doesn't say which way unsigned amounts went, since it may be owed", async () => {
  const card = [{ x: 50, y: 40, text: "Previous balance £100.00" }, { x: 50, y: 60, text: "New balance £150.00" }, ...heads().slice(0, 3), ...row(120, "1 January 2026", "SHOP", "£20.00"), ...row(140, "2 January 2026", "CAFE", "£30.00")];
  const { set, file } = await open(makePdf([card]));
  expect(set.reading?.questions).toMatchObject([{ id: "sign" }]);
  // What the account's CSVs settled says nothing about its PDFs.
  const csv = readFiles([{ name: "a.csv", bytes: new TextEncoder().encode("Date,Description,Amount\n2026-01-01,Shop,-5.00\n2026-01-02,Pay,7.00") }], null, null).reading ?? expect.unreachable();
  expect(csv.questions).toEqual([]);
  expect(readFiles([file], null, csv.layout).reading?.questions).toMatchObject([{ id: "sign" }]);
  for (const { layout } of set.reading?.questions[0]?.options ?? []) {
    const reading = readFiles([file], layout, null).reading ?? expect.unreachable();
    expect(checkStated(reading, 0, file.pdf?.stated ?? expect.unreachable())).toMatchObject({ confirmed: true, differences: [] });
  }
});

test("a dated line whose amount can't be read is counted, never made part of its neighbour", async () => {
  for (const print of [printSigned, printDaily, printYearless]) {
    const found = await open(edited(print(account(), RANGE), (text) => text.replace(/\((-?(?:\\243)?)12\.40\)/, "(12:40)")));
    expect(found.set.reading?.rejected).toHaveLength(1);
    expect(brief(found.set)).toEqual(truth(rows.slice(1)));
    expect(found.set.reading?.settled[0]?.transaction.description).not.toContain("CORNER SHOP");
  }
  // With nothing else in the table, the balances still say that something happened.
  const alone = edited(printSigned(account({ rows: rows.slice(0, 1) }), RANGE), (text) => text.replace("(29 December 2025)", "(29th)").replace("(-\\24312.40)", "(?)").replace("(\\24387.60)", "(?)"));
  expect((await open(alone)).file.refused).toContain("money moved");
});

test("every figure a statement prints has to agree", async () => {
  const twice = edited(printSeveral([account()], RANGE), (text) => text.replace("(Total deposits)", "(Total outgoings)"));
  expect(checked(await open(twice)).differences).toMatchObject([{ figure: "out", says: 16400000 }]);
  const ended = edited(printSigned(account(), RANGE), (text) => text.replace("(Opening balance)", "(Notes)").replace(/\(-\\243199\.15\)(?![\s\S]*\(-\\243199\.15\))/, "(-\\243199.16)"));
  expect(checked(await open(ended)).differences).toMatchObject([{ figure: "closing", says: -1991600, read: -1991500 }]);
  // However many it prints, only so many are kept, since each is held against the others.
  const heads = [{ x: 50, y: 700, text: "Date" }, { x: 400, y: 700, text: "Amount", right: true }];
  const many = Array.from({ length: 800 }, (_, index) => ({ x: 50 + (index % 4) * 130, y: 60 + Math.floor(index / 4) * 3, text: `Closing balance £${index}.00`, size: 2 }));
  const { file } = await open(makePdf([[...many, ...heads, { x: 50, y: 720, text: "1 January 2026" }, { x: 400, y: 720, text: "-£5.00", right: true }]]));
  expect(file.pdf?.stated.closing).toHaveLength(20);
});

describe("a PDF that can't be used", () => {
  const refusal = async (bytes: Uint8Array) => (await open(bytes)).file.refused;

  test("says why, without quoting the file", async () => {
    const good = printSigned(account(), RANGE);
    expect(await refusal(makePdf([SCAN]))).toContain("picture of a statement");
    expect(await refusal(makePdf([[{ x: 50, y: 50, text: "Dear Alice Example" }]]))).toContain("No table of transactions");
    expect(await refusal(printSigned(account(), { ...RANGE, locked: true }))).toContain("password");
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    expect(await refusal(new TextEncoder().encode("%PDF-1.4\nnothing like one"))).toContain("damaged");
    expect(warned.mock.calls).toEqual([["A PDF statement couldn't be read: InvalidPDFException"]]);
    warned.mockRestore();
    expect(await refusal(makePdf(Array.from({ length: 201 }, () => [{ x: 50, y: 50, text: "Page" }])))).toContain("more than 200 pages");
    // Cut short, what is left is either read as far as it goes and fails its own checks, or refused.
    const { set, file } = await open(good.slice(0, good.length * 0.6));
    if (!file.refused && set.reading && file.pdf) expect(checkStated(set.reading, 0, file.pdf.stated)).not.toMatchObject({ confirmed: true, differences: [] });
  });

  test("counts what several hold together as it will be stored", async () => {
    // Letters that take two bytes each, in tables that are each small enough.
    const wide = makePdf([[...heads(), ...Array.from({ length: 300 }, (_, index) => row(120 + index * 2, "1 January 2026", "\u00e9".repeat(3300), "-£5.00").map((print) => ({ ...print, size: 0.25 }))).flat()]]);
    const files = (await openFiles(Array.from({ length: 6 }, () => ({ name: "a.pdf", bytes: wide })))).files;
    expect(files.filter(({ refused }) => refused === undefined).reduce((total, { bytes }) => total + bytes.length, 0)).toBeLessThan(MAX_STATEMENT_BYTES);
    expect(files.at(-1)?.refused).toContain("too much text");
  });

  test("is no longer read once nobody is waiting", async () => {
    const leaving = new AbortController();
    const opening = openFiles([{ name: "a.pdf", bytes: printSigned(account(), RANGE) }], null, leaving.signal);
    leaving.abort();
    await expect(opening).rejects.toThrow("abort");
    expect((await open(printSigned(account(), RANGE))).file.refused).toBeUndefined();
  });

  test("is stopped before it takes too much memory, while everything else goes on", async () => {
    const content = deflateSync(Buffer.alloc(1_500_000_000, " "), { level: 1 });
    const head = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>\nendobj\n";
    const bomb = Buffer.concat([Buffer.from(`${head}4 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`), content, Buffer.from("\nendstream\nendobj\ntrailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF")]);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    expect(await refusal(new Uint8Array(bomb))).toMatch(/too much memory|too long/);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
  });
});

describe("a PDF dropped in the folder", () => {
  let dir: string;
  let db: Database;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "bank-pdf-"));
    db = new Database(join(dir, "timeline.db"));
    initDb(db);
  });
  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function drop(bytes: Uint8Array, name: string, settings: Partial<StatementSettings> = {}) {
    const { set } = await open(printSigned(account(), RANGE));
    if (!set.reading) throw new Error("Nothing read");
    await Bun.write(join(dir, "private-name.pdf"), bytes);
    return importStatement(db, join(dir, "private-name.pdf"), name, { layout: set.reading.layout, ...settings }, "UTC");
  }

  test("imports only when its own figures show that it was read right", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    expect(await drop(printSigned(account(), RANGE), "good")).toEqual({ added: 5, corrected: 0 });
    expect(await drop(printSigned(account(), RANGE), "good")).toEqual({ added: 0, corrected: 0 });
    expect(log.mock.calls.flat().join("\n")).not.toMatch(/SHOP|Alice|private-name/);
    log.mockRestore();
    // Every printed balance still follows, but the closing one doesn't.
    const text = new TextDecoder("latin1").decode(printSigned(account(), RANGE));
    const closing = text.lastIndexOf("\\243199.15)");
    const wrong = Uint8Array.from(`${text.slice(0, closing)}\\243199.16)${text.slice(closing + 11)}`, (char) => char.charCodeAt(0));
    await expect(drop(wrong, "wrong")).rejects.toThrow("don't match the totals or balances");
    const alone = account({ rows: rows.slice(0, 1) });
    const silent = printSigned(alone, { ...RANGE, silent: true });
    await expect(drop(silent, "silent")).rejects.toThrow("no totals or balances to check");
    // Unless it is the one just imported from Sync, or there is nothing in it to add.
    const reviewedFile = statementHash((await open(silent)).file.bytes);
    expect(await drop(silent, "silent", { reviewedFile })).toEqual({ added: 1, corrected: 0 });
    expect(await drop(silent, "silent")).toEqual({ added: 0, corrected: 0 });
  });

  test("is read from the account's own table, and recognised beside its other files' columns", async () => {
    const savings = { title: "Holiday savings", opening: 0, rows: [{ day: "2026-01-01", description: "Transfer", amount: 190000 }] };
    const bytes = printSeveral([account(), savings], RANGE);
    const { set } = await open(bytes);
    if (!set.reading) throw new Error("Nothing read");
    const { layout } = set.reading;
    const table = "holiday savings";
    expect(await drop(bytes, "savings", { others: [layout], table })).toEqual({ added: 1, corrected: 0 });
    await expect(drop(printSeveral([account()], RANGE), "savings", { others: [layout], table })).rejects.toThrow("doesn’t have the table");
    // Which table is the account's has to be known, and by more than its place.
    await expect(drop(bytes, "savings", { others: [layout] })).rejects.toThrow("several tables. Import");
    await expect(drop(printSeveral([savings, savings], RANGE), "savings", { others: [layout], table: "holiday savings #2" })).rejects.toThrow("the same name");
  });
});
