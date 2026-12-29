import { expect, test } from "bun:test";
import { readFiles } from "./files";

const file = (name: string, text: string) => ({ name, bytes: new TextEncoder().encode(text) });
const HEADINGS = "Date,Description,Amount,Balance";
const january = file("january.csv", `${HEADINGS}\n2026-01-15,Shop,-5.00,95.00\n2026-01-20,Cafe,-3.00,92.00`);
const february = file("february.csv", `${HEADINGS}\n2026-02-10,Shop,-2.00,90.00\n2026-02-03,Cafe,-0.00,92.00`);
const april = file("april.csv", `${HEADINGS}\n2026-04-02,Shop,-2.00,60.00\n2026-04-05,Cafe,-4.00,56.00`);

test("reads files with nothing in them, unreadable ones and other columns for what they are", () => {
  const set = readFiles([
    january, file("march.csv", `${HEADINGS}\n`), file("blank.csv", " \n"), february,
    file("card.csv", "Posted on,Merchant,Value\n2026-01-15,Shop,-5.00"), file("notes.csv", "Hello,there\nnothing,here"),
  ], null, null);
  expect(set.used.map(({ name }) => name)).toEqual(["january.csv", "february.csv"]);
  expect(set.empty).toEqual(["march.csv"]);
  expect(set.unusable).toEqual([
    { name: "blank.csv", reason: "There’s nothing in it." },
    { name: "card.csv", reason: "Its columns are different from the other files’." },
    { name: "notes.csv", reason: "No transactions found. Choose a CSV with a date and an amount on each row." },
  ]);
  expect(set.reading).toMatchObject({ balance: { status: "ok" }, gaps: [] });
  expect(set.reading?.transactions).toHaveLength(4);
});

test("knows headings alone by the other files', even words it wouldn't recognise", () => {
  const other = (rows: string) => `When,What,How much,Left\n${rows}`;
  const set = readFiles([file("a.csv", other("2026-01-15,Shop,-5.00,95.00\n2026-01-16,Cafe,-3.00,92.00")), file("b.csv", other(""))], null, null);
  expect(set).toMatchObject({ empty: ["b.csv"], unusable: [] });
});

test("finds the dates no file covers, from balances that each add up", () => {
  expect(readFiles([april, january, february], null, null).reading).toMatchObject({ balance: { status: "ok" }, gaps: [{ after: "2026-02-10", before: "2026-04-02" }] });
  expect(readFiles([april, january, february, file("march.csv", `${HEADINGS}\n2026-03-10,Rent,-28.00,62.00`)], null, null).reading?.gaps).toEqual([]);
});

test("a balance given once a day is no gap", () => {
  const daily = file("daily.csv", `${HEADINGS}\n2026-01-15,Shop,-5.00,\n2026-01-15,Cafe,-3.00,92.00\n2026-01-16,Bus,-2.00,\n2026-01-16,Shop,-1.00,89.00\n2026-01-17,Bus,-2.00,\n2026-01-17,Cafe,-4.00,83.00`);
  expect(readFiles([daily], null, null).reading).toMatchObject({ balance: { status: "ok" }, gaps: [] });
  expect(readFiles([daily, april], null, null).reading?.gaps).toEqual([{ after: "2026-01-17", before: "2026-04-02" }]);
  // One file's only balance can't say which way it is listed, but the other file can.
  const newest = file("newest.csv", `${HEADINGS}\n2026-01-17,Cafe,-4.00,83.00\n2026-01-17,Bus,-2.00,\n2026-01-16,Shop,-1.00,89.00\n2026-01-16,Bus,-2.00,`);
  const day = file("day.csv", `${HEADINGS}\n2026-01-18,Shop,-3.00,78.00\n2026-01-18,Bus,-2.00,`);
  expect(readFiles([newest, day], null, null).reading).toMatchObject({ balance: { status: "ok" }, gaps: [] });
});

test("says which file a balance goes wrong in, without calling it a gap between files", () => {
  const broken = file("broken.csv", `${HEADINGS}\n2026-03-01,A,-1.00,89.00\n2026-03-02,B,-1.00,88.00\n2026-03-03,C,-1.00,70.00\n2026-03-04,D,-1.00,69.00`);
  expect(readFiles([january, february, broken], null, null).reading).toMatchObject({ balance: { status: "wrong", breaks: 1, first: { file: 2, line: 4 } }, gaps: [] });
});

test("asks once for the whole set, and one clear date settles all of it", () => {
  const plain = (rows: string) => `Date,Description,Amount\n${rows}`;
  const ambiguous = [file("a.csv", plain("01/02/2026,Shop,-5.00")), file("b.csv", plain("03/04/2026,Cafe,-3.00"))];
  const { reading } = readFiles(ambiguous, null, null);
  expect(reading?.questions).toMatchObject([{ id: "date-order", options: [{ detail: "1 February 2026 to 3 April 2026" }, { detail: "2 January 2026 to 4 March 2026" }] }]);
  expect(readFiles([...ambiguous, file("c.csv", plain("20/05/2026,Bus,-1.00"))], null, null).reading).toMatchObject({ questions: [], layout: { dateOrder: "dmy" } });
});

test("a renamed column keeps the account's currency", () => {
  const saved = readFiles([file("a.csv", "Date,Description,Amount\n2026-01-15,Shop,-$5.00\n2026-01-16,Shop,-$6.00")], null, null).reading?.layout ?? null;
  expect(saved?.currency).toBe("USD");
  expect(readFiles([file("b.csv", "Date,Details,Amount\n2026-01-15,Shop,-5.00")], null, saved).reading?.transactions[0]?.transaction.currency).toBe("USD");
});

test("refuses a file with the character that separates files, which would import more than the preview shows", () => {
  const text = "Date,Description,Amount\n2026-01-15,Shop,-5.00";
  expect(readFiles([file("a.csv", `${text}\u001c${text}`)], null, null)).toMatchObject({ reading: null, unusable: [{ name: "a.csv", reason: expect.stringContaining("damaged") }] });
});

test("the account's saved columns win a tie, but not against most of the files", () => {
  const card = (name: string) => file(name, "Date,Merchant,Amount\n2026-01-15,Shop,-5.00");
  const saved = readFiles([card("a.csv")], null, null).reading?.layout ?? null;
  expect(readFiles([january, card("a.csv")], null, saved).used.map(({ name }) => name)).toEqual(["a.csv"]);
  expect(readFiles([january, february, card("a.csv")], null, saved).used.map(({ name }) => name)).toEqual(["january.csv", "february.csv"]);
});
