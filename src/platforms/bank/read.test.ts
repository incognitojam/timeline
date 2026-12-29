import { describe, expect, test } from "bun:test";
import { readStatement, type StatementReading } from "./read";
import type { StatementLayout } from "./shared/statement";
import { detectDecimal, parseStatementAmount, parseStatementDate, statementTimestamp } from "./values";

const bytes = (text: string) => new TextEncoder().encode(text);
const read = (text: string, layout: StatementLayout | null = null) => readStatement(bytes(text), layout);
const brief = (reading: StatementReading) =>
  reading.transactions.map(({ transaction }) => `${transaction.day} ${transaction.description} ${transaction.amount / 10_000}`);
const answer = (reading: StatementReading, id: string, label: string) => {
  const layout = reading.questions.find((question) => question.id === id)?.options.find((option) => option.label === label)?.layout;
  if (!layout) throw new Error(`No option ${label} for ${id}`);
  return layout;
};

describe("dates", () => {
  test.each([
    ["2026-01-15", null, "2026-01-15", null],
    ["2026/01/15 09:30", null, "2026-01-15", "09:30:00"],
    ["2026-01-15T09:30:05.123Z", null, "2026-01-15", "09:30:05"],
    ["20260115", null, "2026-01-15", null],
    ["15/01/2026", "dmy", "2026-01-15", null],
    ["01/15/2026 9:05 PM", "mdy", "2026-01-15", "21:05:00"],
    ["15.01.26", "dmy", "2026-01-15", null],
    ["15 Jan 2026", null, "2026-01-15", null],
    ["15-Jan-26", null, "2026-01-15", null],
    ["Thu, 15 January 2026", null, "2026-01-15", null],
    ["Jan 15, 2026", null, "2026-01-15", null],
    ["1st Sept 2026", null, "2026-09-01", null],
    ["2026-01-15 00:00:00", null, "2026-01-15", "00:00:00"],
  ] as const)("%s", (raw, order, day, time) => {
    expect(parseStatementDate(raw, order)).toMatchObject({ day, time });
  });

  test.each([["30/02/2026", "dmy"], ["2026-13-01", null], ["15/01/2026", "mdy"], ["01/02/2026", null], ["15 Foo 2026", null], ["2026-01-15 25:00", null], ["Total", null], ["", null]] as const)(
    "refuses %s", (raw, order) => expect(parseStatementDate(raw, order)).toBeNull());

  test("anchors a date alone to midnight UTC and reads a local time in the host's zone", () => {
    const at = (raw: string) => statementTimestamp(parseStatementDate(raw, null) ?? { day: "", time: null, offset: null }, "Europe/London");
    expect(at("2026-07-15")).toBe("2026-07-15T00:00:00Z");
    expect(at("2026-07-15 09:30")).toBe("2026-07-15T08:30:00.000Z");
    expect(at("2026-07-15T09:30:00Z")).toBe("2026-07-15T09:30:00.000Z");
    expect(at("2026-07-15 09:30:00 +0200")).toBe("2026-07-15T07:30:00.000Z");
  });
});

describe("amounts", () => {
  test.each([
    ["12.50", ".", 12.5], ["-12.50", ".", -12.5], ["\u221212.50", ".", -12.5], ["12.50-", ".", -12.5], ["(1,234.56)", ".", -1234.56],
    ["£1,234.56", ".", 1234.56], ["-£4.50", ".", -4.5], ["£-4.50", ".", -4.5], ["+4.50", ".", 4.5], ["GBP 4.50", ".", 4.5],
    ["1.234,56", ",", 1234.56], ["1 234,56 €", ",", 1234.56], ["1'234.56", ".", 1234.56], ["12.50 DR", ".", -12.5], ["12.50CR", ".", 12.5],
    ["1,234", ".", 1234], [".50", ".", 0.5], ["0.00", ".", 0], ['="12.50"', ".", 12.5],
  ] as const)("%s", (raw, decimal, value) => expect(parseStatementAmount(raw, decimal)?.units).toBe(Math.round(value * 10_000)));

  test.each([["1,23.45", "."], ["12,50", "."], ["abc", "."], ["", "."], ["12-34-56", "."], ["1.2.3", "."], ["-", "."]] as const)(
    "refuses %s", (raw, decimal) => expect(parseStatementAmount(raw, decimal)).toBeNull());

  test("finds the decimal mark from the whole column", () => {
    expect(detectDecimal(["1,234", "5.00"])).toBe(".");
    expect(detectDecimal(["1.234", "5,00"])).toBe(",");
    expect(detectDecimal(["1,234.50"])).toBe(".");
    expect(detectDecimal(["12", "40"])).toBeNull();
  });
});

describe("layouts", () => {
  test("signed amount, header, oldest first", () => {
    const reading = read("Date,Description,Amount,Balance\n2026-01-01,Shop,-5.00,95.00\n2026-01-02,Pay,20.00,115.00\n2026-01-03,Cafe,-3.00,112.00");
    expect(reading).toMatchObject({ questions: [], missing: [], rejected: [], balance: { status: "ok" } });
    expect(brief(reading)).toEqual(["2026-01-01 Shop -5", "2026-01-02 Pay 20", "2026-01-03 Cafe -3"]);
  });

  test("money in and out columns, preamble, newest first, BOM and CRLF", () => {
    const reading = read('\ufeffExample Bank\r\nAccount name,Everyday account\r\nOpening balance,01/01/2026,£100.00\r\n\r\nDate,Details,Paid out,Paid in,Balance\r\n16/01/2026,Pay,,"1,000.00","1,095.00"\r\n15/01/2026,Shop,5.00,,95.00\r\n');
    expect(reading).toMatchObject({ questions: [], balance: { status: "ok" }, table: { header: true, linesAbove: 4 } });
    expect(brief(reading)).toEqual(["2026-01-16 Pay 1000", "2026-01-15 Shop -5"]);
  });

  test("no header, found from the running balance", () => {
    const reading = read("15 Jan 2026,Corner shop,-5.00,95.00\n16 Jan 2026,Corner cafe,-3.00,92.00\n17 Jan 2026,Pay,50.00,142.00");
    expect(reading.layout).toMatchObject({ header: false, roles: { date: "Column 1", description: "Column 2", amount: "Column 3", balance: "Column 4" } });
    expect(brief(reading)).toEqual(["2026-01-15 Corner shop -5", "2026-01-16 Corner cafe -3", "2026-01-17 Pay 50"]);
  });

  test("no header, with money out before money in", () => {
    const reading = read("2026-01-15,Shop,5.00,,95.00\n2026-01-16,Pay,,50.00,145.00\n2026-01-17,Cafe,3.00,,142.00");
    expect(reading.layout.roles).toMatchObject({ moneyOut: "Column 3", moneyIn: "Column 4", balance: "Column 5" });
  });

  test("semicolons, tabs, decimal commas and old single-byte text", () => {
    expect(brief(read("Date;Details;Amount\n15.01.2026;Shop;-1.234,50\n16.01.2026;Cafe;-3,00"))).toEqual(["2026-01-15 Shop -1234.5", "2026-01-16 Cafe -3"]);
    expect(brief(read("Date\tDetails\tAmount\n2026-01-15\tShop, corner\t-5.00"))).toEqual(["2026-01-15 Shop, corner -5"]);
    const latin = Uint8Array.from([...bytes("Date,Details,Amount\n2026-01-15,Shop,-"), 0xa3, ...bytes("5.00")]);
    expect(readStatement(latin, null)).toMatchObject({ layout: { currency: "GBP" }, currencyInFile: true, transactions: [{ transaction: { amount: -50_000 } }] });
  });

  test("optional columns", () => {
    const { transactions } = read("Transaction ID,Date,Time,Name,Description,Amount,Currency,Category,Notes,Status\nT1,2026-01-15,09:30,Alice Example,Rent share,-5.00,EUR,Bills,January,Completed");
    expect(transactions[0]?.transaction).toMatchObject({
      id: "T1", time: "09:30:00", party: "Alice Example", description: "Rent share", currency: "EUR", category: "Bills", notes: "January",
    });
  });

  test("keeps a quote inside plain text and refuses a file cut short inside a quoted value", () => {
    expect(brief(read('Date,Details,Amount\n2026-01-15,5" pipe,-5.00\n2026-01-16,"Shop ""A"", corner",-1.00'))).toEqual(['2026-01-15 5" pipe -5', '2026-01-16 Shop "A", corner -1']);
    expect(() => read('Date,Details,Amount\n2026-01-15,Shop,-5.00\n2026-01-16,"Cafe,-1.00\n2026-01-17,Shop,-5.00')).toThrow("starts on line 3");
  });

  test("a Reference column of codes used once each is the bank's ID, and one of words people typed is notes", () => {
    const rolesOf = (...references: string[]) => read(["Date,Description,Amount,Reference", ...references.map((reference, index) => `2026-01-1${index},Shop,-5.00,${reference}`)].join("\n")).layout.roles;
    expect(rolesOf("TXN260110001", "TXN260110002", "TXN260110003")).toMatchObject({ id: "Reference" });
    const typedIn = [["RENT 01 2026", "RENT 02 2026", "RENT 03 2026"], ["INV-0042-2026", "", "INV-0043-2026"], ["TXN260110001", "TXN260110001", "TXN260110002"], ["1001", "1002", "1003"],
      ["Birthday", "Holidays", "Weddings"], ["INVOICE-9", "INVOICE-10", "INVOICE-11"], ["TXN260110001", "TXN260110002"]];
    for (const typed of typedIn) expect(rolesOf(...typed)).toMatchObject({ notes: "Reference" });
  });

  test("a card's references are its IDs in quotes too, but codes of several lengths may have been typed", () => {
    const rolesOf = (...references: string[]) => read(["Date,Description,Amount,Reference,Extended Details", ...references.map((reference, index) => `2026-01-1${index},Shop,-5.00,${reference},`)].join("\n")).layout.roles;
    const card = ["'AT260000000000000000001'", "'AT260000000000000000002'", "'10002600000000000000009'"];
    expect(rolesOf(...card)).toMatchObject({ id: "Reference", notes: "Extended Details" });
    expect(rolesOf(...card.map((reference) => reference.replaceAll("'", "")))).toMatchObject({ id: "Reference" });
    expect(rolesOf("100000202601151", "1000002026011622", "10000020260117333")).toMatchObject({ notes: "Reference" });
    expect(rolesOf("'INV-2026-01'", "'INV-2026-002'", "'INV-2026-0003'")).toMatchObject({ notes: "Reference" });
  });

  test("the only text a file has is its description, whatever its heading", () => {
    for (const heading of ["Additional Information", "Extended Details", "Location", "Address", "City"]) {
      const { layout, transactions } = read(`Date,${heading},Amount,Type\n2026-01-15,Corner shop,-5.00,CARD\n2026-01-15,Noodle bar,-5.00,CARD\n2026-01-16,Book shop,-7.00,CARD`);
      expect([heading, layout.roles.description]).toEqual([heading, heading]);
      expect(transactions.map(({ transaction }) => transaction.description)).toEqual(["Corner shop", "Noodle bar", "Book shop"]);
    }
  });

  test("a merchant's address is found under the names exports give it, and doesn't change where the headings are", () => {
    const rolesOf = (headings: string) => read(`${headings}\n2026-01-15,Shop,-5.00,1 Example Road,Exampleton,ZZ1 1ZA`).layout.roles;
    expect(rolesOf("Date,Description,Amount,Address,Town/City,Postcode")).toMatchObject({ address: "Address", town: "Town/City", postcode: "Postcode" });
    expect(rolesOf("Date,Description,Amount,Merchant Address,Merchant City,Zip Code")).toMatchObject({ address: "Merchant Address", town: "Merchant City", postcode: "Zip Code" });
    expect(read("Example Bank\nAddress,Town,Postcode\n1 Example Road,Exampleton,ZZ1 1ZA\n\nDate,Description,Amount\n2026-01-15,Shop,-5.00")).toMatchObject({ layout: { columns: ["Date", "Description", "Amount"] }, transactions: [{ line: 6 }] });
  });

  test("a reference that repeats isn't used as an ID", () => {
    const reading = read("Date,Description,Transaction ID,Amount\n2026-01-15,Shop,7,-5.00\n2026-01-16,Shop,7,-6.00");
    expect(reading.layout.roles.id).toBeUndefined();
  });
});

describe("a title above the headings", () => {
  // The byte order mark is text inside the title's quotes, and spreadsheet padding follows it.
  const TITLE = '"ï»¿""Account statement""",,,,';
  const rows = [
    "Date,Time,Description,Amount",
    '9 March 2026,14:05,Alice Example,"12,345.67"', "8 February 2026,09:30,Bob Example,250",
    "7 February 2026,18:45,Alice Example,-500", '9 January 2026,07:15,Interest,"1,002.03"',
  ];

  test.each([["as text", TITLE], ["twice", `\ufeff${TITLE.replace("ï»¿", "\ufeff")}`]])("with its byte order mark %s is skipped, whatever the rows are", (_, title) => {
    const text = [title, ...rows].join("\r\n");
    const reading = read(text);
    expect(reading).toMatchObject({ missing: [], table: { header: true, linesAbove: 1 }, layout: { roles: { date: "Date", time: "Time", amount: "Amount", description: "Description" } } });
    expect(reading.questions.map((question) => question.id)).toEqual(["sign"]);
    const answered = read(text, answer(reading, "sign", "Money in"));
    expect(answered).toMatchObject({ questions: [], rejected: [] });
    expect(answered.transactions.map(({ transaction }) => `${transaction.day} ${transaction.time} ${transaction.amount / 10_000}`)).toEqual([
      "2026-03-09 14:05:00 12345.67", "2026-02-08 09:30:00 250", "2026-02-07 18:45:00 -500", "2026-01-09 07:15:00 1002.03",
    ]);
  });
});

describe("midata", () => {
  const HEADINGS = "Date,Type,Merchant/Description,Debit/Credit,Balance";
  const LIMIT = "Arranged overdraft limit,2026-03-04,+£0.00";
  const midata = (...rows: string[]) => `\ufeff${[HEADINGS, ...rows, "", LIMIT].join("\r\n")}\r\n`;

  test("reads its headings and signs, and leaves out the overdraft limit", () => {
    const reading = read(midata("2026-03-03,DD,EXAMPLE ENERGY,-£20.00,+£80.00", "2026-03-02,CARD,EXAMPLE SHOP,-£5.00,+£100.00", "2026-03-01,CR,************,+£105.00,+£105.00"));
    expect(reading).toMatchObject({ missing: [], questions: [], rejected: [], balance: { status: "ok" }, layout: { roles: { description: "Merchant/Description", amount: "Debit/Credit" }, currency: "GBP" } });
    expect(brief(reading)).toEqual(["2026-03-03 EXAMPLE ENERGY -20", "2026-03-02 EXAMPLE SHOP -5", "2026-03-01 Description hidden by the bank 105"]);
    expect(reading.transactions[2]?.record["Merchant/Description"]).toBe("************");
  });

  test.each([["out", "-£20.00", -20], ["in", "+£20.00", 20]])("one transaction, money %s, needs no choice", (_, amount, value) => {
    const reading = read(midata(`2026-03-03,DD,EXAMPLE ENERGY,${amount},+£80.00`));
    expect(reading).toMatchObject({ missing: [], questions: [], rejected: [] });
    expect(brief(reading)).toEqual([`2026-03-03 EXAMPLE ENERGY ${value}`]);
  });
});

describe("midnight", () => {
  const times = (text: string, layout: StatementLayout | null = null) => read(text, layout).transactions.map(({ transaction }) => transaction.time);

  test("is a date alone when every row has it, and a time when any row has another", () => {
    const only = "Date,Description,Amount\n2026-01-15 00:00:00,Shop,-5.00\n2026-01-16 00:00:00,Cafe,-3.00";
    expect(times(only)).toEqual([null, null]);
    expect(times(`${only}\n2026-01-17 09:30:00,Bus,-1.75`)).toEqual(["00:00:00", "00:00:00", "09:30:00"]);
    expect(times("Date,Time,Description,Amount\n2026-01-15,00:00,Shop,-5.00\n2026-01-16,18:45,Cafe,-3.00")).toEqual(["00:00:00", "18:45:00"]);
  });

  test("is a time in a time column that other rows leave empty", () => {
    expect(times("Date,Time,Description,Amount\n2026-01-15,00:00,Shop,-5.00\n2026-01-16,,Cafe,-3.00")).toEqual(["00:00:00", null]);
    expect(times("Date,Time,Description,Amount\n2026-01-15,00:00,Shop,-5.00\n2026-01-16,00:00,Cafe,-3.00")).toEqual([null, null]);
  });

  test("stays a time in a later file from an account known to give them", () => {
    const { layout } = read("Date,Description,Amount\n2026-01-15 09:30:00,Shop,-5.00");
    expect(times("Date,Description,Amount\n2026-01-16 00:00:00,Cafe,-3.00", layout)).toEqual(["00:00:00"]);
  });
});

describe("damaged and enormous files", () => {
  test.each([
    ["a heading of open brackets", `Date,Description,Amount${"(".repeat(50_000)}\n2026-01-15,Shop,-1.00`],
    ["one endless number", `Date,Description,Amount\n2026-01-15,Shop,-1.00\n2026-01-16,Shop,${"1".repeat(100_000)}x`],
    ["quotes in one endless value", `Date,Description,Amount\n2026-01-15,${" ".repeat(200_000)}x${'"'.repeat(200_000)},-1.00`],
    ["one endless run of spaces", `Date,Description,Amount,Notes\n2026-01-15,Shop,-1.00,x\n2026-01-16,Shop,${" ".repeat(200_000)}x,y`],
    ["one endless row", `Date,Description,Amount\n2026-01-15,Shop,-1.00\n${",x".repeat(100_000)}`],
  ])("reads what it can of a file with %s", (_, text) => {
    expect(read(text).transactions).toHaveLength(1);
  });

  test("doesn't take a column with endless values for a status", () => {
    const rows = Array.from({ length: 500 }, (_, index) => `2026-01-15,Shop,-1.00,Code ${index}`);
    expect(read(["Date,Description,Amount,Status", ...rows].join("\n"))).toMatchObject({ questions: [], layout: { roles: { amount: "Amount" } } });
  });
});

describe("closing lines", () => {
  const TABLE = "Date,Type,Details,Amount,Balance\n2026-03-01,DD,Energy,-20.00,80.00\n2026-03-02,CARD,Shop,-5.00,75.00\n";

  test.each([["short", "Arranged overdraft limit,2026-03-04,0.00"], ["padded to the full width", "Arranged overdraft limit,2026-03-04,0.00,,"], ["several", "Closing balance,75.00\nEnd of statement"]])(
    "%s, are left out and counted", (_, lines) => {
      const reading = read(`${TABLE}\n${lines}\n`);
      expect(reading).toMatchObject({ rejected: [], balance: { status: "ok" }, table: { linesBelow: lines.split("\n").length } });
      expect(reading.transactions).toHaveLength(2);
    });

  test.each([
    ["a full row whose date can't be read", "\nTuesday,DD,Rent,-50.00,25.00"],
    ["a short row with a date in its place", "\n2026-03-03,DD,Rent,-50.00"],
    ["a short row with a damaged date", "\n3 Mrch,DD,Rent,-50.00"],
    ["a label with no blank line before it", "Total,,,-25.00,"],
  ])("%s stays a transaction to report or read", (_, line) => {
    const reading = read(`${TABLE}${line}\n`);
    expect(reading.rejected.length + reading.transactions.length).toBe(3);
  });
});

describe("a first file that shows only part of the picture", () => {
  const PAID = "Date,Type,Description,Paid out,Paid in,Balance";
  const both = `${PAID}\n2026-02-01,DD,Rent,50.00,,45.00\n2026-02-02,CR,Pay,,100.00,145.00\n2026-02-03,CARD,Shop,5.00,,140.00`;
  test.each([
    ["one row out", ["2026-01-15,CARD,Shop,5.00,,95.00"], ["-5"]],
    ["one row out without a balance", ["2026-01-15,CARD,Shop,5.00,,"], ["-5"]],
    ["rows out", ["2026-01-15,CARD,Shop,5.00,,95.00", "2026-01-16,CARD,Cafe,3.00,,92.00", "2026-01-17,CARD,Bus,2.00,,90.00"], ["-5", "-3", "-2"]],
    ["rows out with some balances", ["2026-01-15,CARD,Shop,5.00,,", "2026-01-15,CARD,Cafe,3.00,,92.00", "2026-01-17,CARD,Bus,2.00,,90.00"], ["-5", "-3", "-2"]],
    ["one row in", ["2026-01-15,CR,Pay,,5.00,95.00"], ["5"]],
    ["one row in without a balance", ["2026-01-15,CR,Pay,,5.00,"], ["5"]],
    ["rows in", ["2026-01-15,CR,Pay,,5.00,95.00", "2026-01-16,CR,Gift,,3.00,98.00", "2026-01-17,CR,Refund,,2.00,100.00"], ["5", "3", "2"]],
    ["rows in with some balances", ["2026-01-15,CR,Pay,,5.00,", "2026-01-15,CR,Gift,,3.00,98.00", "2026-01-17,CR,Refund,,2.00,100.00"], ["5", "3", "2"]],
  ])("%s still gives both money columns to the next file", (_, rows, amounts) => {
    const first = read([PAID, ...rows].join("\n"));
    expect(first).toMatchObject({ questions: [], missing: [], rejected: [], layout: { roles: { moneyOut: "Paid out", moneyIn: "Paid in", balance: "Balance" } } });
    expect(brief(first).map((row) => row.split(" ").at(-1))).toEqual(amounts);
    const second = read(both, first.layout);
    expect(second).toMatchObject({ questions: [], rejected: [], balance: { status: "ok" } });
    expect(brief(second)).toEqual(["2026-02-01 Rent -50", "2026-02-02 Pay 100", "2026-02-03 Shop -5"]);
  });

  test("an empty column counts only when its heading says it's for money", () => {
    expect(read("Date,Description,Paid out,Extra\n2026-01-15,Shop,-5.00,\n2026-01-16,Cafe,-3.00,").layout.roles).toEqual({ date: "Date", description: "Description", amount: "Paid out" });
    expect(read("Date,Description,Amount,Paid out,Paid in\n2026-01-15,Shop,-5.00,,").layout.roles.amount).toBe("Amount");
    expect(read("Date,Description,Paid out,Paid in,Withdrawal\n2026-01-15,Shop,,,5.00\n2026-01-16,Pay,,20.00,").layout.roles).toMatchObject({ moneyOut: "Withdrawal", moneyIn: "Paid in" });
  });

  test("a status column that starts empty still keeps declined payments out later", () => {
    const { layout } = read("Date,Description,Amount,Status\n2026-01-15,Shop,-5.00,\n2026-01-16,Cafe,-3.00,");
    expect(read("Date,Description,Amount,Status\n2026-01-17,Shop,-5.00,Declined\n2026-01-18,Cafe,-3.00,", layout)).toMatchObject({ declined: 1, transactions: [{ line: 3 }] });
  });

  /** Reads the first file, checks what it leaves open, and returns what the second makes of it. */
  function thenRead(first: string, open: Partial<StatementLayout>, second: string) {
    const reading = read(first);
    expect(reading).toMatchObject({ questions: [], rejected: [], layout: open });
    return read(second, reading.layout);
  }

  test("leaves the sign of money out open until there is some", () => {
    const later = thenRead(`${PAID}\n2026-01-15,CR,Pay,,100.00,100.00`, { moneyOutNegative: null }, `${PAID}\n2026-01-16,CARD,Shop,-5.00,,95.00\n2026-01-17,CARD,Cafe,-3.00,,92.00`);
    expect(brief(later)).toEqual(["2026-01-16 Shop -5", "2026-01-17 Cafe -3"]);
    expect(later).toMatchObject({ layout: { moneyOutNegative: true }, balance: { status: "ok" } });
  });

  test("leaves the decimal mark open until an amount has one", () => {
    const later = thenRead("Date;Description;Amount\n2026-01-15;Shop;-5\n2026-01-16;Cafe;-3", { decimal: null }, "Date;Description;Amount\n2026-01-17;Shop;-12,50");
    expect(brief(later)).toEqual(["2026-01-17 Shop -12.5"]);
  });

  test.each([["zeros", "0.00", "0.00"], ["amounts marked DR or CR", "5.00 DR", "20.00 CR"]])("leaves the minus sign open after only %s, without asking", (_, one, two) => {
    const HEADINGS = "Date,Description,Amount";
    const later = thenRead(`${HEADINGS}\n2026-01-15,Shop,${one}\n2026-01-16,Pay,${two}`, { negativeIs: null }, `${HEADINGS}\n2026-01-17,Shop,5.00\n2026-01-18,Cafe,3.00`);
    expect(later.questions).toMatchObject([{ id: "sign" }]);
  });

  test("reads a file of plus signs alone as money in, which the owner can change, and still asks about amounts without one", () => {
    const HEADINGS = "Date,Description,Amount";
    const refunds = `${HEADINGS}\n2026-01-15,Refund,+5.00\n2026-01-16,Refund,+3.00`;
    expect(thenRead(refunds, { negativeIs: null, plusIsIn: null }, `${HEADINGS}\n2026-01-17,Shop,5.00`).questions).toMatchObject([{ id: "sign" }]);
    expect(brief(read(refunds))).toEqual(["2026-01-15 Refund 5", "2026-01-16 Refund 3"]);
    expect(brief(read(refunds, { ...read(refunds).layout, negativeIs: "in" }))).toEqual(["2026-01-15 Refund -5", "2026-01-16 Refund -3"]);
  });

  test("leaves open whether a balance is owed until the balance moves", () => {
    const later = thenRead("Date,Description,Amount,Balance\n2026-01-15,Shop,-5.00,105.00", { balanceOwed: null }, "Date,Description,Amount,Balance\n2026-01-16,Shop,-5.00,110.00\n2026-01-17,Cafe,-3.00,113.00");
    expect(later).toMatchObject({ questions: [], layout: { balanceOwed: true }, balance: { status: "ok" } });
    expect(thenRead(`${PAID}\n2026-01-15,CARD,Shop,5.00,,105.00`, { balanceOwed: null }, `${PAID}\n2026-01-16,CARD,Shop,5.00,,110.00\n2026-01-17,CARD,Cafe,3.00,,113.00`).questions).toMatchObject([{ id: "owed" }]);
  });
});

describe("asks rather than guesses", () => {
  const ambiguous = "Date,Description,Amount\n01/02/2026,Shop,-5.00\n03/02/2026,Cafe,-3.00";

  test("dates that read two ways", () => {
    const reading = read(ambiguous);
    expect(reading.transactions).toEqual([]);
    expect(reading.questions).toMatchObject([{ id: "date-order", options: [{ detail: "1 February 2026 to 3 February 2026" }, { detail: "2 January 2026 to 2 March 2026" }] }]);
    expect(brief(read(ambiguous, answer(reading, "date-order", "Day first")))[1]).toBe("2026-02-03 Cafe -3");
    expect(brief(read(ambiguous, answer(reading, "date-order", "Month first")))[1]).toBe("2026-03-02 Cafe -3");
  });

  test("one day past the twelfth settles the order", () => {
    expect(read(`${ambiguous}\n13/02/2026,Shop,-1.00`)).toMatchObject({ questions: [], layout: { dateOrder: "dmy" } });
    expect(read(`${ambiguous}\n02/13/2026,Shop,-1.00`)).toMatchObject({ questions: [], layout: { dateOrder: "mdy" } });
  });

  test("a sign, by a transaction that has an amount", () => {
    const text = "Date,Description,Amount\n2026-06-01,Fee,0.00\n2026-06-02,Shop,3.00";
    expect(read(text).questions[0]?.text).toContain("Shop, 3.00");
    expect(brief(read(text, answer(read(text), "sign", "Money out")))[1]).toBe("2026-06-02 Shop -3");
  });

  test("mostly positive amounts", () => {
    const card = "Date,Description,Amount\n2026-01-15,Shop,5.00\n2026-01-16,Cafe,3.00\n2026-01-17,Refund,-2.00";
    const reading = read(card);
    expect(reading.questions[0]?.text).toContain("Shop, 5.00");
    expect(brief(read(card, answer(reading, "sign", "Money out")))).toEqual(["2026-01-15 Shop -5", "2026-01-16 Cafe -3", "2026-01-17 Refund 2"]);
    expect(brief(read(card, answer(reading, "sign", "Money in")))[0]).toBe("2026-01-15 Shop 5");
  });

  test("a card whose balance is what's owed adds up either way, so it still asks", () => {
    const card = "Date,Description,Amount,Balance\n2026-01-15,Shop,5.00,105.00\n2026-01-16,Cafe,3.00,108.00\n2026-01-17,Cafe,4.00,112.00";
    const reading = read(card);
    const owed = read(card, answer(reading, "sign", "Money out"));
    expect(owed).toMatchObject({ balance: { status: "ok" }, layout: { balanceOwed: true } });
    expect(owed.transactions[0]?.transaction.amount).toBe(-50_000);
    expect(read(card, answer(reading, "sign", "Money in"))).toMatchObject({ balance: { status: "ok" }, layout: { balanceOwed: false } });
  });

  test("a falling balance settles positive amounts as spending", () => {
    const reading = read("Date,Description,Amount,Balance\n2026-01-15,Shop,5.00,95.00\n2026-01-16,Cafe,3.00,92.00");
    expect(reading).toMatchObject({ questions: [], balance: { status: "ok" } });
    expect(brief(reading)[0]).toBe("2026-01-15 Shop -5");
  });

  test("money columns the balance contradicts", () => {
    const swapped = "Date,Description,Credit,Debit,Balance\n2026-01-15,Shop,5.00,,95.00\n2026-01-16,Pay,,50.00,145.00";
    const reading = read(swapped);
    expect(reading.questions.map((question) => question.id)).toEqual(["owed"]);
    expect(brief(read(swapped, answer(reading, "owed", "No, money in and out are swapped")))).toEqual(["2026-01-15 Shop -5", "2026-01-16 Pay 50"]);
  });

  test("a status it doesn't know", () => {
    expect(read("Date,Description,Amount,Status\n2026-01-15,Shop,-5.00,Constructor\n2026-01-16,Cafe,-3.00,Completed").questions).toMatchObject([{ id: "status:Constructor" }]);
    const text = "Date,Description,Amount,Status\n2026-01-15,Shop,-5.00,On hold\n2026-01-16,Cafe,-3.00,Completed";
    const reading = read(text);
    expect(reading.questions[0]?.text).toContain("On hold");
    expect(read(text, answer(reading, "status:On hold", "Not final yet"))).toMatchObject({ pending: 1, transactions: [{ line: 3 }] });
  });

  test("a file without an amount column says so", () => {
    expect(read("Date,Description,First,Second\n2026-01-15,Shop,5.00,7.00\n2026-01-16,Cafe,1.00,9.00").missing).toEqual(["amount"]);
  });
});

describe("amounts that could be misread", () => {
  test.each([["alone", ""], ["beside a good row", "\n2026-01-16,Cafe,-3.00"]])("an unquoted thousands comma %s is refused, not cut short", (_, more) => {
    const reading = read(`Date,Description,Amount\n2026-01-15,Rent,-3,200.00${more}`);
    expect(reading.rejected).toEqual([{ file: 0, line: 2, reason: "More values than columns" }]);
  });

  test("nor when the row ends in empty cells, even if every row has one too many", () => {
    const table = (...rows: string[]) => read(["Date,Description,Amount,Notes", ...rows].join("\n"));
    expect(table("2026-02-02,Rent,-3,200.00,").rejected).toEqual([{ file: 0, line: 2, reason: "More values than columns" }]);
    expect(table("2026-02-02,Rent,-3,200.00,", "2026-02-03,Cafe,-3.00,").rejected).toHaveLength(1);
    for (const amount of ["-3,200", "£-3,200.00", "-£3,200.00"]) expect(table(`2026-02-02,Rent,${amount},`)).toMatchObject({ transactions: [], rejected: [{ line: 2 }] });
    expect(table("2026-02-02,Rent,-3,200.00", "2026-02-03,Cafe,-3.00,Lunch").rejected).toHaveLength(1);
    expect(brief(table("2026-02-02,Rent,-3,200", "2026-02-03,Cafe,-3.00,Lunch"))).toEqual(["2026-02-02 Rent -3", "2026-02-03 Cafe -3"]);
    expect(brief(table("2026-02-02,Rent,-200.00,,", "2026-02-03,Cafe,-3.00,Lunch,"))).toEqual(["2026-02-02 Rent -200", "2026-02-03 Cafe -3"]);
  });

  test.each(["Balance", "Left"])("a whole amount beside a number under %s is not cut, unless only the extra empty cell could say so", (heading) => {
    const table = (...rows: string[]) => read([`Date,Description,Amount,${heading}`, ...rows].join("\n"));
    expect(table("2026-02-02,Cafe,-3,197.00", "2026-02-03,Bus,-2,195.00")).toMatchObject({ rejected: [], transactions: [{ line: 2 }, { line: 3 }] });
    expect(table("2026-02-02,Cafe,-3,197.00,", "2026-02-03,Bus,-2.50,194.50,")).toMatchObject({ rejected: [], transactions: [{ line: 2 }, { line: 3 }] });
    expect(table("2026-02-02,Rent,-3,200.00,")).toMatchObject({ rejected: [{ line: 2 }], transactions: [] });
  });

  test("a cut amount doesn't vouch for the unfamiliar column it lands in, and only a comma cuts one", () => {
    expect(read("Date,Description,Amount,Additional information\n2026-01-02,Rent,-3,200.00,")).toMatchObject({ transactions: [], rejected: [{ line: 2 }] });
    expect(read("Date,Description,Amount,Notes\n2026-01-02,Rent,-12,50,\n2026-01-03,Shop,-4.00,A,")).toMatchObject({ transactions: [{ line: 3 }], rejected: [{ line: 2 }] });
    expect(read("Date,Description,Amount,Notes\n2026-01-02,Rent,-1234,50,")).toMatchObject({ transactions: [], rejected: [{ line: 2 }] });
    expect(read("Date;Description;Amount;Reference\n2026-01-01;Shop;-3;123.45\n2026-01-02;Shop;-4;A")).toMatchObject({ rejected: [], transactions: [{ line: 2 }, { line: 3 }] });
  });

  test("three decimal places are decimals in a currency that has them", () => {
    const text = (currency: string) => `Date,Description,Amount,Currency,Balance\n2026-01-15,Shop,-1.250,${currency},98.750\n2026-01-16,Cafe,-0.750,${currency},98.000`;
    expect(brief(read(text("KWD")))).toEqual(["2026-01-15 Shop -1.25", "2026-01-16 Cafe -0.75"]);
    expect(detectDecimal(["0.750", "1.250"])).toBe(".");
  });

  test.each([["CR", "100.00 CR"], ["a plus", "+100.00"]])("money in marked with %s among unsigned spending still asks, and reads right", (_, payment) => {
    const text = `Date,Description,Amount\n2026-01-15,Shop,20.00\n2026-01-16,Cafe,3.00\n2026-01-17,Payment received,${payment}`;
    const reading = read(text);
    expect(reading.questions[0]?.text).toContain("Shop, 20.00");
    expect(brief(read(text, answer(reading, "sign", "Money out")))).toEqual(["2026-01-15 Shop -20", "2026-01-16 Cafe -3", "2026-01-17 Payment received 100"]);
  });

  test("a card's payments with a minus say that a minus is money in, when most of the rest is spending", () => {
    const card = (...rows: string[]) => read(["Date,Description,Amount", ...rows.map((row, index) => `2026-01-1${index},${row}`)].join("\n"));
    for (const words of ["PAYMENT RECEIVED - THANK YOU", "Payment Thank You-Mobile", "Thank you for your payment"]) {
      expect(brief(card(`${words},-100.00`, "Shop,20.00", "Cafe,3.00", "Shop refund,-5.00"))).toEqual([`2026-01-10 ${words} 100`, "2026-01-11 Shop -20", "2026-01-12 Cafe -3", "2026-01-13 Shop refund 5"]);
    }
    // More words, before or after, can say what became of a payment, so then the usual minus stands.
    for (const words of ["Reversal of payment received", "Payment received returned", "Payment received - thank you - returned", "Payment Thank You-Mobile REVERSAL", "Thank you for your payment to Bob"]) {
      expect(brief(card("Salary,2000.00", `${words},-100.00`, "Groceries,-50.00"))).toEqual(["2026-01-10 Salary 2000", `2026-01-11 ${words} -100`, "2026-01-12 Groceries -50"]);
      expect(brief(card("Salary,2000.00", `${words},-100.00`))).toEqual(["2026-01-10 Salary 2000", `2026-01-11 ${words} -100`]);
    }
    // Where the rest doesn't look like a card's, or there is no payment with a minus, only the owner can tell.
    for (const rows of [["Payment received,-100.00", "Salary,2000.00", "Groceries,-50.00"], ["Payment received,-100.00", "Payment received,-50.00"], ["Refund,-100.00", "Shop,20.00", "Cafe,3.00"], ["Payment received,100.00", "Shop,20.00", "Cafe,3.00"]]) {
      expect([rows, card(...rows).questions.map(({ id }) => id)]).toEqual([rows, ["sign"]]);
    }
  });

  test("a balance and a card's payments that say different things are asked about", () => {
    const text = "Date,Description,Amount,Balance\n2026-01-15,Shop,20.00,120.00\n2026-01-16,Payment received,-50.00,70.00\n2026-01-17,Refund,-5.00,65.00";
    const reading = read(text);
    expect(reading.questions).toMatchObject([{ id: "sign" }]);
    const settled = read(text, answer(reading, "sign", "Money out"));
    expect(settled).toMatchObject({ layout: { negativeIs: "in", balanceOwed: true }, balance: { status: "ok" } });
    expect(brief(settled)).toEqual(["2026-01-15 Shop -20", "2026-01-16 Payment received 50", "2026-01-17 Refund 5"]);
  });

  test("a currency already chosen for the account isn't changed by one amount in another", () => {
    const { layout } = read("Date,Description,Amount\n2026-01-15,Shop,-1.00\n2026-01-16,Cafe,-2.00");
    expect(read("Date,Description,Amount\n2026-01-17,Shop,-€2.00\n2026-01-18,Cafe,-3.00", layout)).toMatchObject({
      layout: { currency: "GBP" }, currencyInFile: false, rejected: [{ line: 2, reason: "Amount is in another currency" }], transactions: [{ line: 3 }],
    });
  });

  test("one damaged byte doesn't change how the rest is read", () => {
    const text = Uint8Array.from([...bytes("Date,Description,Amount\n2026-01-15,Café du coin,-1.00\n2026-01-16,Caf"), 0xe9, ...bytes(",-2.00\n2026-01-17,Crepe,-3.00")]);
    expect(readStatement(text, null).transactions.map(({ transaction }) => transaction.description)).toEqual(["Café du coin", "Caf\ufffd", "Crepe"]);
  });
});

describe("rows left out", () => {
  test("a pending row with no date yet is pending, not unreadable", () => {
    expect(read("Date,Description,Amount,Status\n2026-01-15,Shop,-5.00,Completed\n,Fuel,-90.00,Pending")).toMatchObject({ pending: 1, rejected: [], transactions: [{ line: 2 }] });
  });

  test("counts pending and declined rows and says why others can't be read", () => {
    const reading = read([
      "Date,Description,Amount,Status", "2026-01-15,Shop,-5.00,Completed", "2026-01-15,Fuel,-90.00,Pending", "2026-01-15,Shop,-7.00,Declined",
      "2026-01-32,Shop,-1.00,", "2026-01-16,Shop,,", "2026-01-16,Shop,five,", "2026-01-16,Shop,corner,-5.00,Completed", "Total,,-5.00,",
    ].join("\n"));
    expect(reading).toMatchObject({ pending: 1, declined: 1 });
    expect(reading.transactions).toHaveLength(1);
    expect(reading.rejected).toEqual([
      { file: 0, line: 5, reason: "Date can't be read" }, { file: 0, line: 6, reason: "No amount" }, { file: 0, line: 7, reason: "Amount can't be read" },
      { file: 0, line: 8, reason: "More values than columns" }, { file: 0, line: 9, reason: "Date can't be read" },
    ]);
  });

  test("refuses an amount in another currency than its row", () => {
    expect(read("Date,Description,Amount,Currency\n2026-01-15,Shop,-€5.00,GBP\n2026-01-16,Shop,-£5.00,GBP").rejected).toEqual([{ file: 0, line: 2, reason: "Amount is in another currency" }]);
  });
});

describe("balance", () => {
  test.each([["oldest", 4], ["newest", 5]] as const)("points at the first gap in a file listed %s first", (order, line) => {
    const rows = ["2026-01-15,Shop,-5.00,95.00", "2026-01-16,Cafe,-3.00,92.00", "2026-01-17,Pay,20.00,102.00", "2026-01-18,Shop,-2.00,100.00", "2026-01-19,Shop,-1.00,99.00", "2026-01-20,Shop,-1.00,98.00"];
    const reading = read(["Date,Description,Amount,Balance", ...(order === "oldest" ? rows : rows.reverse())].join("\n"));
    expect(reading.balance).toEqual({ status: "wrong", checked: 6, breaks: 1, first: { file: 0, line, day: "2026-01-17", expected: "£112.00", found: "£102.00" } });
  });

  test("balances that only add up among themselves are a gap", () => {
    expect(read("Date,Description,Amount,Balance\n2026-01-15,A,-5.00,95.00\n2026-01-16,B,-3.00,92.00\n2026-01-17,C,-2.00,50.00\n2026-01-18,D,2.00,52.00").balance)
      .toMatchObject({ status: "wrong", breaks: 1, first: { line: 4, expected: "£90.00", found: "£50.00" } });
  });

  test("a wrong amount column doesn't add up", () => {
    const text = "Date,Description,Fee,Amount,Balance\n2026-01-15,Shop,-1.00,-5.00,95.00\n2026-01-16,Cafe,-1.00,-3.00,92.00\n2026-01-17,Cafe,-1.00,-4.00,88.00";
    const { layout } = read(text);
    expect(read(text, { ...layout, roles: { ...layout.roles, amount: "Fee" } }).balance).toMatchObject({ status: "wrong" });
  });

  test("accepts a day listed in any order and rows with no balance", () => {
    expect(read("Date,Description,Amount,Balance\n2026-01-16,B,-3.00,92.00\n2026-01-16,A,-5.00,95.00\n2026-01-16,C,-2.00,90.00").balance).toEqual({ status: "ok" });
    expect(read("Date,Description,Amount,Balance\n2026-01-15,A,-5.00,95.00\n2026-01-16,B,-3.00,92.00\n2026-01-17,C,3.00,95.00\n2026-01-18,D,5.00,100.00").balance).toEqual({ status: "ok" });
    expect(read("Date,Description,Amount,Balance\n2026-01-17,D,-1.00,89.00\n2026-01-16,C,-2.00,90.00\n2026-01-16,B,-3.00,\n2026-01-15,A,-5.00,95.00").balance).toEqual({ status: "ok" });
  });

  test("a pending payment already counted in the balance is no gap", () => {
    expect(read("Date,Description,Amount,Balance,Status\n2026-01-15,A,-5.00,95.00,Completed\n2026-01-16,B,-3.00,92.00,Pending\n2026-01-17,C,-2.00,90.00,Completed").balance).toEqual({ status: "ok" });
  });

  test("keeps currencies apart", () => {
    expect(read("Date,Description,Amount,Currency,Balance\n2026-01-15,A,-5.00,GBP,95.00\n2026-01-15,B,-1.00,EUR,9.00\n2026-01-16,C,-3.00,GBP,92.00\n2026-01-16,D,-2.00,EUR,7.00").balance).toEqual({ status: "ok" });
  });
});
