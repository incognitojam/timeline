import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../../db/schema";
import { Database } from "../../db/sqlite";
import { Rng } from "../../seed/rng";
import { joinFiles, readFiles } from "./files";
import { countLookalikes, matchTransactions } from "./match";
import { importStatement, statementHash } from "./parser";
import { readStatement, type StatementTransaction } from "./read";
import { assignColumn, type StatementLayout, type StatementSettings } from "./shared/statement";

const ACCOUNT = "Everyday account";
let dir: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bank-"));
  db = new Database(join(dir, "timeline.db"));
  initDb(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const bytes = (text: string) => new TextEncoder().encode(text);

/** Imports as the web app does: the owner has seen the preview of this file. */
async function reviewed(text: string, layout: StatementLayout | null = null, account = ACCOUNT) {
  const reading = readStatement(bytes(text), layout);
  expect(reading).toMatchObject({ questions: [], missing: [] });
  return drop(text, reading.layout, account, statementHash(bytes(text)));
}

/** Imports as a file dropped in the inbox folder does. */
async function drop(text: string, layout: StatementLayout, account = ACCOUNT, reviewedFile?: string) {
  const { added, corrected } = await importText(text, { layout, ...(reviewedFile ? { reviewedFile } : {}) }, account);
  return { added, corrected };
}

function importText(text: string, settings: StatementSettings, account = ACCOUNT, saveLayout?: (layout: StatementLayout) => void) {
  const path = join(dir, "statement.csv");
  writeFileSync(path, text);
  return importStatement(db, path, account, settings, "UTC", saveLayout);
}

/** One account over several imports, each saving its columns for the next as the service does. */
function openAccount() {
  let saved: StatementLayout | null = null;
  const stored = () => events().map((event) => JSON.parse(event.raw_data).row as Record<string, string>);
  const run = (text: string, layout: StatementLayout, reviewedFile?: string) =>
    importText(text, { layout, ...(reviewedFile ? { reviewedFile } : {}) }, ACCOUNT, (settled) => { saved = settled; });
  return {
    /** `change` is what the owner does to the columns on screen; `answer` picks an option of each question. */
    review: async (text: string, { change, answer }: { change?: (layout: StatementLayout) => StatementLayout; answer?: string } = {}) => {
      const read = (layout: StatementLayout | null) => {
        const { reading } = readFiles([{ name: "a.csv", bytes: bytes(text) }], layout, saved, [], stored());
        if (!reading) throw new Error("Nothing to read");
        return reading;
      };
      let reading = read(null);
      if (change) reading = read(change(reading.layout));
      for (let option; (option = reading.questions[0]?.options.find(({ label }) => label === answer)); ) reading = read(option.layout);
      expect(reading).toMatchObject({ questions: [], missing: [] });
      return run(text, reading.layout, statementHash(bytes(text)));
    },
    drop: (text: string) => {
      if (!saved) throw new Error("No columns saved");
      return run(text, saved);
    },
  };
}

/** Imports several files at once, as the web app does. */
async function reviewedSet(...texts: string[]) {
  const set = readFiles(texts.map((text, index) => ({ name: `${index + 1}.csv`, bytes: bytes(text) })), null, null);
  if (!set.reading) throw new Error("Nothing to read");
  expect(set.reading).toMatchObject({ questions: [], missing: [] });
  const joined = joinFiles(set.used);
  const path = join(dir, "statements.csv");
  writeFileSync(path, joined);
  return { set, result: await importStatement(db, path, ACCOUNT, { layout: set.reading.layout, reviewedFile: statementHash(joined) }, "UTC") };
}

const events = () => db.query<{ id: number; source_id: string; source_account: string; type: string; timestamp: string; title: string; raw_data: string }, []>(
  "SELECT id, source_id, source_account, type, timestamp, title, raw_data FROM events WHERE source = 'bank' ORDER BY timestamp, title, id").all();
const titles = () => events().map((event) => `${event.timestamp.slice(0, 10)} ${event.title}`);

const HEADER = "Date,Description,Amount";
const JANUARY = `${HEADER}\n2026-01-14,Coffee,-3.20\n2026-01-15,Coffee,-3.20\n2026-01-15,Coffee,-3.20\n2026-01-16,Pay,100.00\n2026-01-16,Shop,-9.99`;

describe("duplicates", () => {
  test("the same file twice adds nothing, and identical purchases on one day both stay", async () => {
    expect(await reviewed(JANUARY)).toEqual({ added: 5, corrected: 0 });
    expect(await reviewed(JANUARY)).toEqual({ added: 0, corrected: 0 });
    expect(titles().filter((title) => title === "2026-01-15 -£3.20 - Coffee")).toHaveLength(2);
  });

  test("a later export adds the second identical purchase its first half-day missed", async () => {
    await reviewed(`${HEADER}\n2026-01-14,Shop,-1.00\n2026-01-15,Coffee,-3.20`);
    expect(await reviewed(`${HEADER}\n2026-01-15,Coffee,-3.20\n2026-01-15,Coffee,-3.20\n2026-01-16,Shop,-2.00`)).toMatchObject({ added: 2 });
    expect(events()).toHaveLength(4);
  });

  test("row order, spacing and letter case don't matter", async () => {
    await reviewed(JANUARY);
    const [header, ...rows] = JANUARY.replace(/Coffee/g, "COFFEE ").split("\n");
    expect(await reviewed([header, ...rows.reverse()].join("\n"))).toEqual({ added: 0, corrected: 0 });
  });

  test("thousands of identical rows are matched and numbered without crawling", async () => {
    const text = [HEADER, ...Array.from({ length: 5000 }, () => "2026-01-15,Coffee,-3.20")].join("\n");
    expect(await reviewed(text)).toMatchObject({ added: 5000 });
    expect(await reviewed(`${text}\n2026-01-15,Coffee,-3.20`)).toMatchObject({ added: 1 });
  });

  test("nor are thousands on one day that differ only in their descriptions or times", () => {
    let reads = 0;
    const rows = (name: string, time: string | null, balance: number | null) => Array.from({ length: 2000 }, (_, index): StatementTransaction => ({
      day: "2026-01-15", offset: null, amount: -32_000, currency: "GBP", balance, id: null, party: null, category: null, notes: null, place: null,
      get time() {
        reads++;
        return time;
      },
      get description() {
        reads++;
        return `${name} ${index}`;
      },
    }));
    for (const [first, second, balance] of [[null, null, null], ["09:00:00", "10:00:00", 50_000]] as const) {
      const stored = rows("Shop", first, balance).map((transaction, eventId) => ({ eventId, transaction }));
      reads = 0;
      expect(matchTransactions(rows("Cafe", second, balance), stored).eventIds.every((id) => id === null)).toBe(true);
      // Comparing every pair would read them millions of times.
      expect(reads).toBeLessThan(400_000);
    }
  });

  test("accounts are separate", async () => {
    await reviewed(JANUARY);
    expect(await reviewed(JANUARY, null, "Savings")).toMatchObject({ added: 5 });
  });

  test("overlapping whole-day exports in any order give exactly the real history", async () => {
    const rng = new Rng("bank-overlap");
    for (let round = 0; round < 25; round++) {
      db.run("DELETE FROM events");
      const history: { day: number; row: string }[] = [];
      for (let day = 1; day <= 28; day++) {
        for (let n = rng.int(0, 4); n > 0; n--) {
          history.push({ day, row: `2026-02-${String(day).padStart(2, "0")},${rng.pick(["Coffee", "Bus", "Shop"])},-${rng.pick(["1.75", "3.20"])}` });
        }
      }
      history.push({ day: 1, row: "2026-02-01,Rent,-500.00" }, { day: 28, row: "2026-02-28,Bus,-1.75" });
      const files = [[1, 28], ...Array.from({ length: 5 }, () => { const from = rng.int(1, 28); return [from, rng.int(from, 28)]; })] as [number, number][];
      for (const [from, to] of rng.shuffle(files)) {
        const rows = history.filter(({ day }) => day >= from && day <= to).map(({ row }) => row);
        if (rows.length > 0) await reviewed([HEADER, ...(rng.chance(0.5) ? rows : rows.reverse())].join("\n"));
      }
      const expected = history.map(({ row }) => { const [day, name, amount] = row.split(","); return `${day} -£${amount?.slice(1)} - ${name}`; });
      expect(titles().sort()).toEqual(expected.sort());
    }
  });

  test("known limit: two exports that each hold a different one of two identical purchases keep one", async () => {
    await reviewed(`${HEADER}\n2026-01-15,Coffee,-3.20`);
    expect(await reviewed(`${HEADER}\n2026-01-15,Coffee,-3.20\n2026-01-16,Shop,-2.00`)).toMatchObject({ added: 1 });
  });
});

describe("several files at once", () => {
  test("overlapping files in any order count each transaction once", async () => {
    const rng = new Rng("bank-files");
    for (let round = 0; round < 15; round++) {
      db.run("DELETE FROM events");
      const history = Array.from({ length: 28 }, (_, index) => index + 1).flatMap((day) =>
        Array.from({ length: rng.int(1, 4) }, () => ({ day, row: `2026-02-${String(day).padStart(2, "0")},${rng.pick(["Coffee", "Bus"])},-${rng.pick(["1.75", "3.20"])}` })));
      const spans = [[1, 12], [10, 20], [18, 28], ...Array.from({ length: 3 }, () => { const from = rng.int(1, 28); return [from, rng.int(from, 28)]; })] as [number, number][];
      const files = rng.shuffle(spans).map(([from, to]) => [HEADER, ...history.filter(({ day }) => day >= from && day <= to).map(({ row }) => row)].join("\n"));
      const { set, result } = await reviewedSet(...files);
      expect(result.added).toBe(history.length);
      expect(set.reading?.repeated).toBe(files.reduce((rows, file) => rows + file.split("\n").length - 1, 0) - history.length);
      expect(await reviewedSet(...files)).toMatchObject({ result: { added: 0, corrected: 0 } });
    }
  });

  test("one failing row stops all of them", async () => {
    db.run("CREATE TRIGGER refuse BEFORE INSERT ON events WHEN NEW.title LIKE '%Rent%' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    await expect(reviewedSet(JANUARY, `${HEADER}\n2026-02-01,Shop,-1.00\n2026-02-02,Rent,-500.00`)).rejects.toThrow("refused");
    expect(events()).toEqual([]);
  });

  test("numbers IDs afresh in each file without losing or repeating any", async () => {
    const file = (...rows: string[]) => ["ID,Date,Description,Amount", ...rows.map((row, index) => `${index + 1},${row}`)].join("\n");
    const { result } = await reviewedSet(file("2026-01-15,Coffee,-3.20", "2026-01-16,Shop,-1.00"), file("2026-01-16,Shop,-1.00", "2026-01-17,Bus,-1.75"));
    expect(result.added).toBe(3);
  });
});

/** Rows such as "12:00 Cafe -5 95", with the balance last and "?" for one that isn't given. */
const parsed = (rows: readonly string[]) => rows.map((row): StatementTransaction => {
  const [, time, description = "", amount, balance] = /^(?:(\d\d:\d\d) )?(.+) (-?\d+) (\d+|\?)$/.exec(row) ?? [];
  return { day: "2026-05-05", time: time ? `${time}:00` : null, offset: null, description, party: null, amount: Number(amount) * 10_000, currency: "GBP", balance: balance === "?" ? null : Number(balance) * 10_000, id: null, category: null, notes: null, place: null };
});

/** What importing `file` adds to an account that has `stored`, and how many of those the preview warns of. */
function imported(stored: readonly StatementTransaction[], file: readonly StatementTransaction[]) {
  const items = stored.map((transaction, eventId) => ({ eventId, transaction }));
  const matches = matchTransactions(file, items);
  return { added: file.filter((_, index) => matches.eventIds[index] === null), warned: countLookalikes(file, items, matches) };
}

describe("two files of one history", () => {
  const reversed = <T,>(rows: readonly T[]) => [...rows].reverse();
  const shops = Array.from({ length: 9 }, (_, index) => `Shop ${index} -1 ${93 - index}`);
  test.each([
    ["a purchase between two alike", ["Cafe -5 95"], ["09:00 Cafe -5 95", "10:00 Refund 5 100", "11:00 Bus -5 95", "12:00 Cafe -5 90"],
      { added: ["Bus 95", "Cafe 90", "Refund 100"], back: [], warns: false }],
    // The reworded one is added again, but never silently.
    ["one reworded row among many that aren't", ["Train -6 94", ...shops, "Cafe -5 80"], [...shops, "CARD Cafe -5 80", "Cafe -5 75", "Refund 25 100", "Cinema -6 94"],
      { added: ["CARD Cafe 80", "Cafe 75", "Cinema 94", "Refund 100"], back: ["Cafe 80", "Train 94"], warns: true }],
  ])("lose nothing in any order: %s", (_, first, second, { added, back, warns }) => {
    const names = (rows: readonly StatementTransaction[]) => rows.map(({ description, balance }) => `${description} ${(balance ?? 0) / 10_000}`).sort();
    for (const [a, b] of [[first, second], [reversed(first), second], [first, reversed(second)], [reversed(first), reversed(second)]] as const) {
      const [one, two] = [imported(parsed(a), parsed(b)), imported(parsed(b), parsed(a))];
      expect([names(one.added), names(two.added)]).toEqual([added, back]);
      expect([one.warned > 0, two.warned > 0]).toEqual([warns, warns]);
    }
  });

  test.each([
    ["words that both files have aren't reworded", ["Cafe -5 95", "Bus -5 90"], ["Bus -5 95", "Train -5 90"], ["Train 90"]],
    ["a day with a balance missing isn't one in another order", ["Cafe -5 95", "Bus -3 ?"], ["Bus -3 ?", "Cafe -5 87"], ["Cafe 87"]],
    ["nor are two days that each end where they began", ["Cafe -5 95", "Refund 5 100"], ["Cafe -5 85", "Refund 5 90"], ["Cafe 85", "Refund 90"]],
  ])("add what they aren't sure of, with a warning: %s", (_, first, second, added) => {
    const names = (rows: readonly StatementTransaction[]) => rows.map(({ description, balance }) => `${description} ${(balance ?? 0) / 10_000}`);
    for (const [one, two] of [[first, second], [second, first]] as const) {
      for (const [a, b] of [[one, two], [reversed(one), two], [one, reversed(two)], [reversed(one), reversed(two)]] as const) {
        const result = imported(parsed(a), parsed(b));
        // Imported the other way round, the first file's own rows are the ones in doubt.
        if (one === first) expect(names(result.added)).toEqual(expect.arrayContaining(added));
        expect(result.added).toHaveLength(added.length);
        expect(result.warned).toBe(added.length);
      }
    }
  });

  test("warn when a row without a balance could be either of two stored ones, and leaves the other", () => {
    for (const [stored, file, fresh] of [[["Pay 7 104", "Pay 7 ?"], ["Pay 7 ?", "CARD Pay 7 111"], "CARD Pay"], [["CARD Pay 7 107", "Pay 7 ?"], ["Pay 7 ?", "Pay 7 114"], "Pay"]] as const) {
      const { added, warned } = imported(parsed(stored), parsed(file));
      expect(added.map(({ description }) => description)).toEqual([fresh]);
      expect(warned).toBe(1);
    }
  });

  test("lose nothing and repeat nothing without a warning, with refunds and days listed in any order", () => {
    type Row = StatementTransaction & { n: number };
    const rng = new Rng("bank-two-files");
    let imports = 0;
    for (let round = 0; round < 3000; round++) {
      const history: Row[] = [];
      for (let day = 1, balance = 1_000_000; day <= 3; day++) {
        for (let hour = 8, end = 8 + rng.int(0, 6); hour < end; hour++) {
          // A refund, or a payment that brings back a balance the account just had. Some days end where they began.
          const back = history.length > 0 && rng.chance(0.4) ? (rng.pick(history.slice(-4)).balance ?? 0) - balance : 0;
          const amount = back || rng.pick([-50_000, -50_000, -30_000, 70_000]);
          balance += amount;
          history.push({ n: history.length, day: `2026-05-0${day}`, time: `${String(hour).padStart(2, "0")}:00:00`, offset: null, description: amount > 0 ? "Pay" : rng.pick(["Cafe", "Bus", "Shop"]), party: null, amount, currency: "GBP", balance, id: null, category: null, notes: null, place: null });
        }
      }
      const timed = rng.chance(0.3);
      const wording = rng.pick(["same", "one", "all"]);
      const file = (second: boolean): Row[] => {
        // Files with times can begin or end at any hour. Without, part of a day can hold a purchase nobody could tell from another.
        const [from, to] = timed ? [rng.int(0, 16), rng.int(0, 16)] : [rng.int(1, 3), rng.int(1, 3)];
        const [start, end] = [Math.min(from, to), Math.max(from, to)];
        const part = history.filter((row) => (timed ? row.n >= start && row.n <= end : Number(row.day.slice(-1)) >= start && Number(row.day.slice(-1)) <= end));
        const lone = rng.pick(part.length > 0 ? part : [undefined]);
        const balances = rng.pick(["every row", "every row", "once a day", "some rows", "none"]);
        // One reworded row whose balance the order changes too can't be known.
        const reorder = !timed && wording !== "one" && rng.chance(0.3);
        const rows = [1, 2, 3].flatMap((day) => {
          const listed = part.filter((row) => row.day.endsWith(String(day)));
          let balance = (listed[0]?.balance ?? 0) - (listed[0]?.amount ?? 0);
          return (reorder ? rng.shuffle(listed) : listed).map((row, index): Row => {
            balance += row.amount;
            const reworded = second && (wording === "all" || (wording === "one" && row === lone));
            return { ...row, time: timed ? row.time : null, description: reworded ? `CARD ${row.description}` : row.description, balance: balances === "every row" || (balances === "once a day" && index === listed.length - 1) || (balances === "some rows" && rng.chance(0.6)) ? balance : null };
          });
        });
        return rng.chance(0.5) ? rows : reversed(rows);
      };
      const [one, two] = [file(false), file(true)];
      for (const [stored, next] of [[one, two], [two, one]] as const) {
        if (stored.length === 0 || next.length === 0) continue;
        imports++;
        const { added, warned } = imported(stored, next);
        // Rows alike in what they were can stand for one another, so they are counted.
        const alike = (rows: readonly StatementTransaction[], row: Row) => (rows as Row[]).filter(({ n }) => { const other = history[n]; const own = history[row.n]; return other?.day === own?.day && other?.amount === own?.amount && other?.description === own?.description; }).length;
        const fresh = next.filter(({ n }) => !stored.some((row) => row.n === n));
        for (const row of fresh) expect(alike(added, row)).toBeGreaterThanOrEqual(alike(fresh, row));
        if (added.length > fresh.length) expect(warned).toBeGreaterThan(0);
      }
    }
    expect(imports).toBeGreaterThan(4000);
  });
});

describe("descriptions the bank hides", () => {
  const MIDATA = "Date,Type,Merchant/Description,Debit/Credit,Balance";

  test("different transactions stay apart even across files", async () => {
    await reviewed(`${MIDATA}\n2026-03-01,CR,******,+£50.00,+£150.00`);
    expect(await reviewed(`${MIDATA}\n2026-03-01,CR,******,+£50.00,+£200.00\n2026-03-02,DD,ENERGY,-£5.00,+£195.00`)).toMatchObject({ added: 2 });
    expect(await reviewed(`${MIDATA}\n2026-03-01,CR,******,+£50.00,+£150.00\n2026-03-01,CR,******,+£50.00,+£200.00`)).toMatchObject({ added: 0 });
  });

  test("match the same transaction described by another export, both ways round", async () => {
    const hidden = `${MIDATA}\n2026-03-01,CR,******,+£50.00,+£150.00\n2026-03-02,DD,ENERGY,-£5.00,+£145.00`;
    const named = `${HEADER}\n2026-03-01,Alice Example,50.00\n2026-03-02,Energy,-5.00\n2026-03-03,Shop,-1.00\n2026-03-04,Shop,-1.00`;
    await reviewed(hidden);
    expect(await reviewed(named)).toMatchObject({ added: 2 });
    db.run("DELETE FROM events");
    await reviewed(named);
    expect(await reviewed(hidden)).toMatchObject({ added: 0 });
    expect(titles()[0]).toBe("2026-03-01 +£50.00 - Alice Example");
  });

  test("a row that gives its balance is paired before one that could match anything", async () => {
    await reviewed(`${MIDATA}\n2026-03-01,DD,******,-£1.00,+£99.00\n2026-03-01,DD,******,-£1.00,+£98.00`);
    for (const rows of [["B,-1.00,", "A,-1.00,99.00"], ["A,-1.00,99.00", "B,-1.00,"]]) {
      expect(await reviewed(["Date,Description,Amount,Balance", ...rows.map((row) => `2026-03-01,${row}`)].join("\n"))).toMatchObject({ added: 0 });
    }
  });

  test("rows with a known balance are paired by it, whatever else could take their place", async () => {
    await reviewed(`${MIDATA}\n2026-03-01,DD,******,-£1.00,+£99.00\n2026-03-01,DD,******,-£1.00,+£98.00`);
    expect(await reviewed("Date,Description,Amount,Balance\n2026-03-01,******,-1.00,\n2026-03-01,Cafe,-1.00,99.00")).toMatchObject({ added: 0 });
    // A payment, its refund and the payment again leave the same balance twice.
    const day = (...rows: string[]) => ["Date,Time,Description,Amount,Balance", ...rows.map((row) => `2026-04-01,${row}`)].join("\n");
    expect(await reviewed(day(",******,-3.00,97.00", "10:00,Refund,3.00,100.00", "11:00,******,-3.00,97.00"))).toMatchObject({ added: 3 });
    expect(await reviewed(day("11:00,Bus,-3.00,97.00", "10:00,Refund,3.00,100.00", "09:00,Bus,-3.00,97.00"))).toMatchObject({ added: 0 });
    expect(await reviewed(day("09:00,Bus,-3.00,97.00", "10:00,Refund,3.00,100.00", ",Bus,-3.00,97.00"))).toMatchObject({ added: 0 });
  });

  test("a purchase after a refund, with the balance another left, is a transaction of its own", async () => {
    const balances = "Date,Description,Amount,Balance";
    await reviewed(`${balances}\n2026-06-01,Shop,-5.00,95.00\n2026-06-01,Shop,5.00,100.00`);
    const lunch = `${balances}\n2026-06-01,Lunch,-5.00,95.00`;
    await expect(drop(lunch, readStatement(bytes(lunch), null).layout)).rejects.toThrow("1 row may already be imported");
    expect(await reviewed(lunch)).toMatchObject({ added: 1 });
    // Nor does one among rows that are worded the same as before.
    await reviewed(`${balances}\n2026-06-02,A,-1.00,94.00\n2026-06-02,B,-2.00,92.00\n2026-06-02,C,-4.00,88.00\n2026-06-02,C,4.00,92.00`);
    expect(await reviewed(`${balances}\n2026-06-02,A,-1.00,94.00\n2026-06-02,B,-2.00,92.00\n2026-06-02,D,-4.00,88.00`)).toMatchObject({ added: 1 });
  });

  test("the same day, amount and balance is the same transaction, however it is worded", async () => {
    const balances = "Date,Description,Amount,Balance";
    await reviewed(`${balances}\n2026-05-01,Cafe,-3.00,97.00\n2026-05-01,Bus,-3.00,94.00`);
    expect(await reviewed(`${balances}\n2026-05-01,CARD 01 CAFE GB,-3.00,97.00\n2026-05-01,CARD 01 BUS GB,-3.00,94.00\n2026-05-01,CARD 01 SHOP GB,-3.00,91.00`)).toMatchObject({ added: 1 });
    expect(titles()).toEqual(["2026-05-01 -£3.00 - Bus", "2026-05-01 -£3.00 - CARD 01 SHOP GB", "2026-05-01 -£3.00 - Cafe"]);
    // One alone can't be told from a purchase after a refund, so it is added with a warning, however much else is new.
    await reviewed(`${balances}\n2026-05-02,Cafe,-5.00,86.00`);
    const one = `${balances}\n2026-05-02,CARD 01 CAFE GB,-5.00,86.00\n2026-05-02,CARD 01 BUS GB,-1.00,85.00\n2026-05-02,CARD 01 SHOP GB,-2.00,83.00\n2026-05-02,CARD 01 PUB GB,-4.00,79.00`;
    await expect(drop(one, readStatement(bytes(one), null).layout)).rejects.toThrow("1 row may already be imported");
    db.run("DELETE FROM events WHERE timestamp LIKE '2026-05-02%'");
    // The same goes for a row that has lost its ID, or has the same time. At another time it is another transaction.
    const file = (...rows: string[]) => `Date,Time,Description,Amount,Balance,Transaction ID\n${rows.map((row) => `2026-05-03,${row}`).join("\n")}`;
    const refund = "10:00,Refund,5.00,100.00,AA00001235";
    await reviewed(file("09:00,Cafe,-5.00,95.00,AA00001234"));
    for (const again of ["09:00,Card Cafe,-5.00,95.00,", ",Card Cafe,-5.00,95.00,", "09:00,Card Cafe,-5.00,,"]) {
      const text = file(again, refund, "12:00,Pub,-1.00,99.00,AA00001237", "13:00,Kiosk,-2.00,97.00,AA00001238", "14:00,Shop,-4.00,93.00,AA00001239");
      await expect(drop(text, readStatement(bytes(text), null).layout)).rejects.toThrow("1 row may already be imported");
    }
    const another = file(refund, "11:00,Bus,-5.00,95.00,", "12:00,Pub,-1.00,94.00,AA00001237", "13:00,Kiosk,-2.00,92.00,AA00001238");
    expect(await drop(another, readStatement(bytes(another), null).layout)).toMatchObject({ added: 4 });
    db.run("DELETE FROM events WHERE timestamp LIKE '2026-05-03%'");
    // Nor is one a repeat when both its time and balance are others.
    await reviewed("Date,Time,Description,Amount,Balance\n2026-05-04,09:00,Bus,-3.00,97.00\n2026-05-04,12:00,Lunch,-8.00,89.00");
    const evening = "Date,Time,Description,Amount,Balance\n2026-05-04,12:00,Lunch,-8.00,89.00\n2026-05-04,18:00,Bus,-3.00,86.00\n2026-05-04,19:00,Shop,-1.00,85.00\n2026-05-04,20:00,Pub,-4.00,81.00";
    expect(await drop(evening, readStatement(bytes(evening), null).layout)).toMatchObject({ added: 3 });
    db.run("DELETE FROM events WHERE timestamp LIKE '2026-05-04%'");
    // Nor is one with the same words and another balance the stored one. Both are added, and nothing is lost.
    await reviewed(`${balances}\n2026-05-05,Cafe,-5.00,95.00\n2026-05-05,Bus,-3.00,92.00`);
    const both = `${balances}\n2026-05-05,CARD Cafe,-5.00,95.00\n2026-05-05,Bus,-3.00,92.00\n2026-05-05,Cafe,-5.00,87.00`;
    await expect(drop(both, readStatement(bytes(both), null).layout)).rejects.toThrow("2 rows may already be imported");
    expect(await reviewed(both)).toMatchObject({ added: 2 });
    db.run("DELETE FROM events WHERE timestamp LIKE '2026-05-05%'");
    // A row with the same words as a stored one is the surer match, even without a balance.
    await reviewed(`${balances}\n2026-05-01,CARD 01 CAFE GB,-3.00,97.00\n2026-05-01,CARD 01 BUS GB,-3.00,94.00\n2026-05-01,Kiosk,-3.00,91.00\n2026-05-01,CARD 01 SHOP GB,-3.00,`);
    expect(titles()).toContain("2026-05-01 -£3.00 - Kiosk");
  });

  test("don't take the place of a row that has the same words and no balance", async () => {
    const balances = "Date,Description,Amount,Balance";
    await reviewed(`${balances}\n2026-07-01,Cafe,-5.00,95.00`);
    await reviewed(`${balances}\n2026-07-01,Cafe,-5.00,\n2026-07-01,Refund,5.00,100.00\n2026-07-01,******,-5.00,95.00`);
    expect(titles()).toEqual(["2026-07-01 +£5.00 - Refund", "2026-07-01 -£5.00 - Cafe", "2026-07-01 -£5.00 - Description hidden by the bank"]);
    // Nor when only one of the exports gives times.
    await reviewed("Date,Time,Description,Amount,Balance\n2026-07-03,09:00,Cafe,-5.00,95.00");
    await reviewed(`${balances}\n2026-07-03,Cafe,-5.00,\n2026-07-03,Refund,5.00,100.00\n2026-07-03,******,-5.00,95.00`);
    expect(titles().filter((title) => title.startsWith("2026-07-03") && title.includes("Cafe"))).toHaveLength(1);
    // With balances that differ, the hidden one is the stored one and the other is new.
    await reviewed(`${balances}\n2026-07-02,Cafe,-5.00,90.00`);
    expect(await reviewed(`${balances}\n2026-07-02,******,-5.00,90.00\n2026-07-02,Cafe,-5.00,85.00`)).toMatchObject({ added: 1 });
    expect(events().filter(({ raw_data }) => raw_data.includes("85.00"))).toHaveLength(1);
  });

  test("show a readable title and keep the asterisks", async () => {
    await reviewed(`${MIDATA}\n2026-03-01,CR,******,+£50.00,+£150.00`);
    expect(titles()).toEqual(["2026-03-01 +£50.00 - Description hidden by the bank"]);
    expect(JSON.parse(events()[0]?.raw_data ?? "").row["Merchant/Description"]).toBe("******");
  });
});

describe("transaction IDs", () => {
  const WITH_IDS = "Transaction ID,Date,Description,Amount\nT1,2026-01-15,Coffee,-3.20\nT2,2026-01-15,Coffee,-3.20";

  test("short ones in quotes still tell equal purchases in separate files apart", async () => {
    const file = (id: string) => `Transaction ID,Date,Description,Amount\n${id},2026-01-15,Coffee,-3.20\n${id.replace("123", "223")},2026-01-16,Shop ${id.replaceAll("'", "")},-5.00`;
    const { layout } = readStatement(bytes(file("'123456'")), null);
    expect(await drop(file("'123456'"), layout)).toEqual({ added: 2, corrected: 0 });
    expect(await reviewed(file("'123457'"), layout)).toEqual({ added: 2, corrected: 0 });
    expect(events().filter(({ title }) => title.endsWith("Coffee"))).toHaveLength(2);
    expect(await reviewed(file("'123457'"), layout)).toEqual({ added: 0, corrected: 0 });
  });

  test("tell identical purchases in separate files apart, even when a description changes", async () => {
    await reviewed("Transaction ID,Date,Description,Amount\nT1,2026-01-15,Coffee,-3.20\nT0,2026-01-14,Shop,-1.00");
    expect(await reviewed("Transaction ID,Date,Description,Amount\nT0,2026-01-14,Corner Shop,-1.00\nT2,2026-01-15,Coffee,-3.20")).toMatchObject({ added: 1 });
    expect(events().map((event) => event.source_id).sort()).toEqual(["id:T0", "id:T1", "id:T2"]);
  });

  test("match rows from an export without them, both ways round", async () => {
    await reviewed(WITH_IDS);
    expect(await reviewed(`${HEADER}\n2026-01-15,Coffee,-3.20\n2026-01-15,Coffee,-3.20`)).toMatchObject({ added: 0 });
    db.run("DELETE FROM events");
    await reviewed(`${HEADER}\n2026-01-15,Coffee,-3.20`);
    expect(await reviewed(WITH_IDS)).toMatchObject({ added: 1 });
  });

  test("row numbers that restart in every file lose and repeat nothing", async () => {
    await reviewed("ID,Date,Description,Amount\n1,2026-01-15,Coffee,-3.20\n2,2026-01-16,Shop,-1.00\n3,2026-01-17,Bus,-1.75");
    expect(await reviewed("ID,Date,Description,Amount\n1,2026-01-16,Shop,-1.00\n2,2026-01-17,Bus,-1.75\n3,2026-01-18,Rent,-500.00")).toMatchObject({ added: 1 });
    expect(events()).toHaveLength(4);
  });

  test("a reference used again another month, or a row number, never hides a real transaction", async () => {
    const file = (...rows: string[]) => ["Transaction reference,Date,Description,Amount", ...rows].join("\n");
    await reviewed(file("RENT-1,2026-01-03,Rent,-500.00", "SHOP-1,2026-01-04,Shop,-9.00"));
    expect(await reviewed(file("RENT-1,2026-02-03,Rent,-500.00"))).toMatchObject({ added: 1 });
    expect(await reviewed(file("RENT-1,2026-01-03,Rent,-500.00", "SHOP-1,2026-01-04,Shop,-9.00"))).toMatchObject({ added: 0 });
    db.run("DELETE FROM events");
    const fares = (month: string) => ["ID,Date,Description,Amount", `1,2026-${month}-05,Bus,-3.00`, `2,2026-${month}-06,Bus,-3.00`].join("\n");
    await reviewed(fares("01"));
    expect(await reviewed(fares("02"))).toMatchObject({ added: 2 });
    expect(await reviewed("ID,Date,Description,Amount\n1,2026-02-06,Bus,-3.00\n2,2026-02-07,Bus,-3.00")).toMatchObject({ added: 1 });
  });

  test("row numbers that restart part-way through a day don't hide a purchase at another time", async () => {
    const file = (...times: string[]) => ["ID,Date,Time,Description,Amount", ...times.map((time, index) => `${index + 1},2026-01-15,${time},Bus,-3.00`)].join("\n");
    await reviewed(file("09:00", "10:00"));
    expect(await reviewed(file("10:00", "11:00"))).toMatchObject({ added: 1 });
    expect(events().map(({ timestamp }) => timestamp.slice(11, 16))).toEqual(["09:00", "10:00", "11:00"]);
    expect(await reviewed(file("12:00"))).toMatchObject({ added: 1 });
    const [header, first, , last] = file("09:00", "10:00", "11:00").split("\n");
    expect(await reviewed([header, first, last?.replace(/^3/, "2")].join("\n"))).toMatchObject({ added: 0 });
  });

  test("a row number never vouches for a different transaction, nor for one an earlier file numbered the same", async () => {
    const file = (...rows: string[]) => ["ID,Date,Description,Amount,Balance", ...rows.map((row, index) => `${index + 1},${row}`)].join("\n");
    await reviewed(file("2026-11-01,Shop,-3.00,97.00"));
    expect(await reviewed(file("2026-11-01,Cafe,-3.00,94.00", "2026-11-01,Shop,-3.00,97.00"))).toMatchObject({ added: 1 });
    expect(titles()).toEqual(["2026-11-01 -£3.00 - Cafe", "2026-11-01 -£3.00 - Shop"]);
    await reviewed(file("2026-11-02,Bus,-3.00,91.00"));
    expect(await reviewed(file("2026-11-02,Bus,-3.00,91.00", "2026-11-01,Cafe,-3.00,94.00", "2026-11-01,Shop,-3.00,97.00"))).toMatchObject({ added: 0 });
  });

  test("a bank's own ID still matches after the bank corrects the time", async () => {
    const file = (time: string) => `Transaction ID,Date,Time,Description,Amount\nTX-00012345,2026-01-15,${time},Bus,-3.00`;
    await reviewed(file("09:00"));
    expect(await reviewed(file("09:05"))).toMatchObject({ added: 0 });
  });

  test("IDs made afresh for every export don't repeat transactions", async () => {
    await reviewed("ID,Date,Description,Amount\na1,2026-01-15,Coffee,-3.20\na2,2026-01-16,Shop,-1.00");
    expect(await reviewed("ID,Date,Description,Amount\nb1,2026-01-15,Coffee,-3.20\nb2,2026-01-16,Shop,-1.00\nb3,2026-01-17,Bus,-1.75")).toMatchObject({ added: 1 });
  });
});

test("times tell purchases apart when both exports have them, and match a date alone", async () => {
  await reviewed("Date,Description,Amount\n2026-01-15 09:00,Coffee,-3.20");
  expect(await reviewed("Date,Description,Amount\n2026-01-15 15:00,Coffee,-3.20")).toMatchObject({ added: 1 });
  expect(await reviewed(`${HEADER}\n2026-01-15,Coffee,-3.20\n2026-01-15,Coffee,-3.20`)).toMatchObject({ added: 0 });
});

describe("fixing a mistake", () => {
  test("a sign the owner turns round stays that way for the next file", async () => {
    const account = openAccount();
    await account.review(`${HEADER}\n2026-01-01,Shop,+5.00`, { change: (layout) => ({ ...layout, negativeIs: "in", balanceOwed: null }) });
    expect(await account.review(`${HEADER}\n2026-01-02,Bus,3.00`)).toEqual({ added: 1, corrected: 0 });
    expect(titles()).toEqual(["2026-01-01 -£5.00 - Shop", "2026-01-02 -£3.00 - Bus"]);
  });

  test("a minus the owner calls money in settles the plus signs before it too", async () => {
    const account = openAccount();
    await account.review(`${HEADER}\n2026-12-01,Shop,+5.00`);
    const change = (layout: StatementLayout): StatementLayout => ({ ...layout, negativeIs: "in", balanceOwed: null });
    expect(await account.review(`${HEADER}\n2026-12-02,Payment,-3.00`, { change })).toEqual({ added: 1, corrected: 1 });
    expect(await account.review(`${HEADER}\n2026-12-03,Bus,2.00`)).toEqual({ added: 1, corrected: 0 });
    expect(titles().map((title) => title.slice(11))).toEqual(["-£5.00 - Shop", "+£3.00 - Payment", "-£2.00 - Bus"]);
  });

  test("the same columns in another order are read on their own", async () => {
    const account = openAccount();
    await account.review("Date,Description,Paid out,Paid in\n2026-01-01,Shop,-5.00,");
    expect(await account.review("Description,Date,Paid out,Paid in\nPay,2026-01-02,,4.00")).toEqual({ added: 1, corrected: 0 });
    expect(titles()[0]).toBe("2026-01-01 -£5.00 - Shop");
  });

  test("asks nothing the account's earlier rows settle once another column is chosen", async () => {
    const account = openAccount();
    await account.review("Date,Posted date,Description,Amount\n2026-02-15,16/02/2026,Shop,-3.00");
    const change = (layout: StatementLayout) => assignColumn(layout, "Posted date", "date");
    expect(await account.review("Date,Posted date,Description,Amount\n2026-03-01,02/03/2026,Cafe,-4.00", { change })).toEqual({ added: 1, corrected: 1 });
    expect(titles()).toEqual(["2026-02-16 -£3.00 - Shop", "2026-03-02 -£4.00 - Cafe"]);
  });

  test("writes no transaction when what it settled can't be saved", async () => {
    const { layout } = readStatement(bytes(JANUARY), null);
    await expect(importText(JANUARY, { layout }, ACCOUNT, () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect(events()).toEqual([]);
  });

  test("another amount column is read by the file it's chosen for, then corrects the earlier rows", async () => {
    const billed = (layout: StatementLayout) => assignColumn(layout, "Billed", "amount");
    const account = openAccount();
    await account.review("Date,Description,Amount,Billed,Balance\n2026-01-01,Refund,20.00,-20.00,120.00", { answer: "Money in" });
    const file = "Date,Description,Amount,Billed,Balance\n2026-01-02,Shop,-10.00,10.00,110.00\n2026-01-03,Cafe,-3.00,3.00,107.00";
    await account.review(file, { change: billed });
    expect(titles().map((title) => title.slice(11))).toEqual(["+£20.00 - Refund", "-£10.00 - Shop", "-£3.00 - Cafe"]);

    db.run("DELETE FROM events");
    const marks = openAccount();
    await marks.review("Date;Description;Amount;Billed\n2026-01-01;Shop;-7;-1.234");
    await marks.review("Date;Description;Amount;Billed\n2026-01-02;Shop;-7;-10.00\n2026-01-03;Cafe;-7;-3.00", { change: billed });
    expect(titles().map((title) => title.slice(11))).toEqual(["-£1.23 - Shop", "-£10.00 - Shop", "-£3.00 - Cafe"]);
  });

  test("asks about earlier rows the file can't settle, rather than turning them round", async () => {
    const account = openAccount();
    await account.review("Date,Description,Amount,Billed\n2026-01-01,Shop,-5.00,5.00");
    const next = "Date,Description,Amount,Billed\n2026-01-02,Fee,-1.00,0.00";
    expect(await account.review(next, { change: (layout) => assignColumn(layout, "Billed", "amount"), answer: "Money out" })).toMatchObject({ added: 1 });
    expect(titles()[0]).toBe("2026-01-01 -£5.00 - Shop");
  });

  test("never corrects more than the owner was told", async () => {
    await reviewed(TWO_TEXTS, wrong());
    const layout: StatementLayout = { ...wrong(), dateOrder: "dmy" };
    await expect(importText(TWO_TEXTS, { layout, reviewedFile: statementHash(bytes(TWO_TEXTS)), corrects: 1 })).rejects.toThrow("has changed since");
  });

  const TWO_TEXTS = "Date,Type,Details,Amount\n01/02/2026,Card,Coffee,-3.20\n03/02/2026,Card,Coffee,-3.20\n03/02/2026,Transfer,Rent,-500.00";
  const wrong = (): StatementLayout => ({
    ...readStatement(bytes(TWO_TEXTS), null).layout, dateOrder: "mdy", negativeIs: "in",
    roles: { date: "Date", description: "Type", amount: "Amount" },
  });

  test("importing again with the right columns corrects every event in place", async () => {
    await reviewed(TWO_TEXTS, wrong());
    const before = events();
    expect(titles()).toEqual(["2026-01-02 +£3.20 - Card", "2026-03-02 +£3.20 - Card", "2026-03-02 +£500.00 - Transfer"]);

    const right: StatementLayout = { ...wrong(), dateOrder: "dmy", negativeIs: "out", roles: { date: "Date", description: "Details", amount: "Amount" } };
    expect(await reviewed(TWO_TEXTS, right)).toEqual({ added: 0, corrected: 3 });
    expect(titles()).toEqual(["2026-02-01 -£3.20 - Coffee", "2026-02-03 -£3.20 - Coffee", "2026-02-03 -£500.00 - Rent"]);
    expect(events().map((event) => event.id).sort()).toEqual(before.map((event) => event.id).sort());
    const rows = (list: typeof before) => list.map((event) => JSON.stringify(JSON.parse(event.raw_data).row)).sort();
    expect(rows(events())).toEqual(rows(before));
    expect(await reviewed(TWO_TEXTS, right)).toEqual({ added: 0, corrected: 0 });
  });

  test("a newer file corrects the earlier files too", async () => {
    await reviewed(TWO_TEXTS, wrong());
    const right: StatementLayout = { ...wrong(), dateOrder: "dmy", negativeIs: "out", roles: { date: "Date", description: "Details", amount: "Amount" } };
    expect(await reviewed("Date,Type,Details,Amount\n03/02/2026,Transfer,Rent,-500.00\n04/02/2026,Card,Shop,-1.00", right)).toEqual({ added: 1, corrected: 3 });
    expect(events()).toHaveLength(4);
  });
});

test("importing again after the host's time zone changes moves nothing", async () => {
  const text = "Date,Description,Amount\n2026-07-15 09:00,Coffee,-3.20";
  const { layout } = readStatement(bytes(text), null);
  const path = join(dir, "statement.csv");
  writeFileSync(path, text);
  const settings = { layout, reviewedFile: statementHash(bytes(text)) };
  await importStatement(db, path, ACCOUNT, settings, "Europe/London");
  expect(await importStatement(db, path, ACCOUNT, settings, "Asia/Tokyo")).toMatchObject({ added: 0, corrected: 0 });
});

describe("a card's export", () => {
  const HEADINGS = "Date,Description,Card Member,Amount,Extended Details,Address,Town/City,Postcode,Reference,Category";
  const ROWS = [
    "25/01/2026,PAYMENT RECEIVED - THANK YOU,A CARDHOLDER,-100.00,,,,,'10002600000000000000009',",
    "15/01/2026,SUPERMARKET            EXAMPLETON,A CARDHOLDER,12.50,GOODS,1 EXAMPLE ROAD,EXAMPLETON,ZZ1 1ZA,'AT260000000000000000001',General Purchases-Groceries",
    "13/01/2026,GADGET STORE,A CARDHOLDER,-40.00,,4 EXAMPLE ROAD,EXAMPLETON,ZZ1 1ZD,'AT260000000000000000004',General Purchases-Electronics Stores",
    "10/01/2026,DENTIST,A CARDHOLDER,\"1,060.00\",,5 EXAMPLE ROAD,EXAMPLETON,ZZ1 1ZE,'AT260000000000000000005',Business Services-Health Care Services",
    "09/01/2026,CLOUD SERVICE,A CARDHOLDER,3.82,Foreign Spend Amount: 5.00 EXAMPLE DOLLAR,\"100 EXAMPLE STREET\nSUITE 200\",SAMPLE CITY,00000,'AT260000000000000000006',General Purchases-Computer Supplies",
    "08/01/2026,GOODWILL CREDIT,A CARDHOLDER,-5.00,,,,,'AT260000000000000000008',",
  ];
  const card = (rows: readonly string[]) => [HEADINGS, ...rows].join("\n");
  const stored = () => db.query<Record<string, string | null>, []>("SELECT source_id, type, title, content, location_name FROM events ORDER BY timestamp DESC").all().map((event) => Object.values(event));

  test("keeps its references, addresses and details, and tells payments, refunds and other credits apart", async () => {
    expect(await reviewed(card(ROWS))).toEqual({ added: 6, corrected: 0 });
    expect(stored()).toEqual([
      ["id:10002600000000000000009", "transaction:payment", "+£100.00 - PAYMENT RECEIVED - THANK YOU", "+£100.00 - PAYMENT RECEIVED - THANK YOU", null],
      ["id:AT260000000000000000001", "transaction:groceries", "-£12.50 - SUPERMARKET EXAMPLETON", "GOODS — General Purchases-Groceries — 1 EXAMPLE ROAD, EXAMPLETON, ZZ1 1ZA", "1 EXAMPLE ROAD, EXAMPLETON, ZZ1 1ZA"],
      ["id:AT260000000000000000004", "transaction:refund", "+£40.00 refund from GADGET STORE", "General Purchases-Electronics Stores — 4 EXAMPLE ROAD, EXAMPLETON, ZZ1 1ZD", "4 EXAMPLE ROAD, EXAMPLETON, ZZ1 1ZD"],
      ["id:AT260000000000000000005", "transaction:health", "-£1,060.00 - DENTIST", "Business Services-Health Care Services — 5 EXAMPLE ROAD, EXAMPLETON, ZZ1 1ZE", "5 EXAMPLE ROAD, EXAMPLETON, ZZ1 1ZE"],
      ["id:AT260000000000000000006", "transaction:shopping", "-£3.82 - CLOUD SERVICE", "Foreign Spend Amount: 5.00 EXAMPLE DOLLAR — General Purchases-Computer Supplies — 100 EXAMPLE STREET SUITE 200, SAMPLE CITY, 00000", "100 EXAMPLE STREET SUITE 200, SAMPLE CITY, 00000"],
      ["id:AT260000000000000000008", "transaction:credit", "+£5.00 - GOODWILL CREDIT", "+£5.00 - GOODWILL CREDIT", null],
    ]);
  });

  test("overlapping exports match by reference, however it is quoted or padded, even when the description changes", async () => {
    const account = openAccount();
    await account.review(card(ROWS.slice(2)));
    const written = [(row: string) => row, (row: string) => row.replaceAll("'", ""), (row: string) => row.replace(/'(\w+)'/, "  $1 "), (row: string) => row.replace(/'(\w+)'/, "\"=\"\"$1\"\"\""), (row: string) => row.replace(/'(\w+)'/, "\u2018$1\u2019")];
    for (const [index, write] of written.entries()) expect(await account.review(card(ROWS.map(write)))).toEqual({ added: index === 0 ? 2 : 0, corrected: 0 });
    expect(await account.review(card(ROWS.map((row) => row.replace("DENTIST,", "DENTAL PRACTICE,"))))).toEqual({ added: 0, corrected: 0 });
    expect(events()).toHaveLength(6);
  });

  test("a payment or refund is only called one where the row says so", async () => {
    const typesOf = async (text: string, answer?: string) => {
      db.run("DELETE FROM events");
      await openAccount().review(text, { answer });
      return events().map(({ type }) => type.replace("transaction:", ""));
    };
    // What a card's balance shows is as good as the sign of its amounts.
    expect(await typesOf("Date,Merchant,Debit,Credit,Balance,Category\n2026-01-15,Shop,20.00,,120.00,Shopping\n2026-01-16,Autopay,,50.00,70.00,\n2026-01-17,Shop,,5.00,65.00,Shopping\n2026-01-18,Adjustment,,1.00,64.00,", "Yes, it’s what I owe"))
      .toEqual(["shopping", "payment", "refund", "credit"]);
    // A category of more than one kind is the first of them, and a row that says it is a refund isn't told so twice.
    expect(await typesOf("Date,Description,Amount,Category\n2026-01-15,Shop,20.00,Cash & shopping\n2026-01-16,Gym,20.00,Health & leisure\n2026-01-17,Payment received,-50.00,\n2026-01-18,Shop refund,-5.00,Shopping")).toEqual(["shopping", "entertainment", "payment", "refund"]);
    expect(titles().at(-1)).toBe("2026-01-18 +£5.00 - Shop refund");
    // Money that comes into an account of one's own is neither, wherever it was paid in.
    expect(await typesOf("Date,Description,Amount,Address,Category\n2026-01-15,Shop,-20.00,1 Example Road,Shopping\n2026-01-16,Payment received,50.00,,Income\n2026-01-17,Cafe,-5.00,,Eating out\n2026-01-18,Cash paid in,5.00,1 Example Road,\n2026-01-19,Shop,-2.00,,")).toEqual(["shopping", "credit", "food", "credit", "transaction"]);
  });

  /** Leaves what is stored as it was before addresses, payments and refunds were read and quotes were left off IDs. */
  function asBefore(): void {
    for (const { id, title, raw_data } of events()) {
      const { row, transaction: { place: _place, ...transaction } } = JSON.parse(raw_data);
      const quoted = `'${transaction.id}'`;
      db.run("UPDATE events SET source_id = ?, type = ?, title = ?, location_name = NULL, raw_data = ? WHERE id = ?", [
        `id:${quoted}`, title.startsWith("+") ? "transaction:credit" : "transaction", title.replace("refund from", "-"), JSON.stringify({ row, transaction: { ...transaction, id: quoted } }), id,
      ]);
    }
  }

  test("rows stored before this are found and corrected, not added again", async () => {
    const older = card(ROWS.slice(2));
    const { address: _address, town: _town, postcode: _postcode, ...roles } = readStatement(bytes(card(ROWS)), null).layout.roles;
    const layout = { ...readStatement(bytes(card(ROWS)), null).layout, roles };
    await importText(older, { layout, reviewedFile: statementHash(bytes(older)) });
    asBefore();
    // From the folder nothing already stored changes, since nobody has been told of it.
    expect(await drop(card(ROWS.slice(1)), layout)).toEqual({ added: 1, corrected: 0 });
    expect(await reviewed(card(ROWS), layout)).toEqual({ added: 1, corrected: 4 });
    expect(await reviewed(card(ROWS), layout)).toEqual({ added: 0, corrected: 0 });
    expect(stored().map(([, type]) => type)).toEqual(["transaction:payment", "transaction:groceries", "transaction:refund", "transaction:health", "transaction:shopping", "transaction:credit"]);
    // An account keeps the columns saved for it, so its addresses come once their column is chosen.
    expect(stored().map((row) => row.at(-1))).toEqual([null, null, null, null, null, null]);
    expect(await reviewed(card(ROWS), assignColumn(layout, "Address", "address"))).toEqual({ added: 0, corrected: 4 });
    expect(stored().map((row) => row.at(-1))).toEqual([null, "1 EXAMPLE ROAD", "4 EXAMPLE ROAD", "5 EXAMPLE ROAD", "100 EXAMPLE STREET SUITE 200", null]);
  });

  test("an ID stored with its quotes is the same without them in another of the bank's exports", async () => {
    await reviewed(card(ROWS));
    asBefore();
    expect(await reviewed("ID,Posted Date,Details,Amount\nAT260000000000000000005,2026-01-10,DENTIST,-1060.00")).toEqual({ added: 0, corrected: 0 });
  });
});

describe("a file nobody has previewed", () => {
  const layoutOf = (text: string) => readStatement(bytes(text), null).layout;

  test("imports with the saved columns when nothing needs checking", async () => {
    expect(await drop(JANUARY, layoutOf(JANUARY))).toMatchObject({ added: 5 });
  });

  test.each([
    ["no saved columns", JANUARY, undefined, "no columns saved"],
    ["different columns", "Date,Details,Amount\n2026-01-15,Shop,-1.00", layoutOf(JANUARY), "columns are different"],
    ["an unread first line and no header", "2026-01-32,Shop,-1.00\n2026-01-15,Shop,-1.00", layoutOf("2026-01-15,Shop,-1.00"), "1 line above the first transaction"],
    ["a row it can't read", `${JANUARY}\n2026-01-17,Shop,`, layoutOf(JANUARY), "1 row can't be read"],
  ] as const)("is refused with %s", async (_, text, layout, message) => {
    const path = join(dir, "statement.csv");
    writeFileSync(path, text);
    await expect(importStatement(db, path, ACCOUNT, layout && { layout }, "UTC")).rejects.toThrow(message);
    expect(events()).toEqual([]);
  });

  test("is refused when another account already has it, and changes nothing that's already imported", async () => {
    const { layout } = await reviewed(JANUARY, null, "Savings").then(() => ({ layout: layoutOf(JANUARY) }));
    await expect(drop(JANUARY, layout)).rejects.toThrow("Another account already has most");
    await reviewed(`${HEADER}\n2026-03-01,Tea,-2.00`);
    const before = events();
    expect(await drop(`${HEADER}\n2026-03-01,Tea,-2.00\n2026-03-02,Tea,-2.00`, { ...layout, negativeIs: "in" })).toEqual({ added: 1, corrected: 0 });
    expect(events().filter((event) => before.some(({ id }) => id === event.id))).toEqual(before);
  });

  test("is accepted when it adds nothing, even if its balance has a gap", async () => {
    const gap = "Date,Description,Amount,Balance\n2026-01-15,A,-5.00,95.00\n2026-01-16,B,-3.00,92.00\n2026-01-17,C,-2.00,50.00\n2026-01-18,D,-2.00,48.00\n2026-01-19,E,-1.00,47.00\n2026-01-20,F,-1.00,46.00";
    await reviewed(gap);
    expect(await drop(`${gap}\n`, layoutOf(gap))).toEqual({ added: 0, corrected: 0 });
  });

  test("reads a plus as money in the first time one appears among unsigned spending", async () => {
    const spending = `${HEADER}\n2026-01-15,Shop,5.00\n2026-01-16,Cafe,3.00`;
    const [out] = readStatement(bytes(spending), null).questions[0]?.options ?? [];
    if (!out) throw new Error("Expected a question about money out");
    const { layout } = readStatement(bytes(spending), out.layout);
    await drop(spending, layout);
    await drop(`${HEADER}\n2026-01-17,Shop,4.00\n2026-01-18,Refund,+10.00`, layout);
    await drop(`${HEADER}\n2026-01-19,Refund,+7.00`, layout);
    expect(titles().slice(2)).toEqual(["2026-01-17 -£4.00 - Shop", "2026-01-18 +£10.00 - Refund", "2026-01-19 +£7.00 - Refund"]);
  });

  test.each([
    ["a plus sign", "Date,Description,Amount", "2026-01-15,Shop,5.00", "2026-01-18,Refund,+10.00\n2026-01-19,Shop,2.00", "2026-01-20,Shop,4.00"],
    ["the sign of money out", "Date,Description,Paid out,Paid in", "2026-01-15,Pay,,5.00", "2026-01-18,Shop,-10.00,\n2026-01-19,Pay,,2.00", "2026-01-20,Pay,,4.00"],
    ["the decimal mark", "Date;Description;Amount", "2026-01-15;Shop;-5", "2026-01-18;Shop;-12,50\n2026-01-19;Shop;-1.234,50", "2026-01-20;Shop;-4"],
    ["the order of its dates", "Date,Description,Amount", "2026-01-15,Shop,-5.00", "18/01/2026,Shop,-10.00\n02/01/2026,Shop,-2.00", "2026-01-20,Shop,-4.00"],
  ])("settles %s for its own rows, and a later file without any changes none of them", async (_, header, first, dropped, last) => {
    const account = openAccount();
    expect(await account.review(`${header}\n${first}`, { answer: "Money out" })).toMatchObject({ added: 1 });
    expect(await account.drop(`${header}\n${dropped}`)).toMatchObject({ added: 2 });
    const before = events();
    expect(await account.review(`${header}\n${last}`)).toEqual({ added: 1, corrected: 0 });
    expect(events().filter(({ id }) => before.some((event) => event.id === id))).toEqual(before);
  });

  test("keeps a first refund as money in once spending without a sign follows it", async () => {
    const account = openAccount();
    await account.review(`${HEADER}\n2026-01-15,Refund,+5.00`);
    const spending = `${HEADER}\n2026-01-16,Shop,4.00`;
    await expect(account.drop(spending)).rejects.toThrow("more than one way");
    expect(await account.review(spending, { answer: "Money out" })).toEqual({ added: 1, corrected: 0 });
    expect(titles()).toEqual(["2026-01-15 +£5.00 - Refund", "2026-01-16 -£4.00 - Shop"]);
  });

  test("needs no answer about a sign an earlier file already showed", async () => {
    const account = openAccount();
    await account.review(`${HEADER}\n2026-01-15,Fee,0.00`);
    await account.drop(`${HEADER}\n2026-01-16,Shop,-5.00\n2026-01-17,Cafe,-3.00`);
    expect(await account.drop(`${HEADER}\n2026-01-18,Pay,100.00`)).toMatchObject({ added: 1 });
    expect(titles().at(-1)).toBe("2026-01-18 +£100.00 - Pay");
  });

  test("settles what a balance shows, and a later preview of refunds changes nothing", async () => {
    const account = openAccount();
    const rows = (...lines: string[]) => ["Date,Description,Amount,Balance", ...lines].join("\n");
    await account.review(rows("2026-01-01,Refund,+5.00,100.00"));
    await account.drop(rows("2026-01-02,Shop,5.00,95.00", "2026-01-03,Bus,2.00,93.00"));
    await account.drop(rows("2026-01-04,Refund,+3.00,96.00"));
    expect(await account.review(rows("2026-01-05,Refund,+4.00,100.00"))).toEqual({ added: 1, corrected: 0 });
    expect(titles().map((title) => title.slice(11, 17))).toEqual(["+£5.00", "-£5.00", "-£2.00", "+£3.00", "+£4.00"]);
  });

  test("reads a reversal in the money-out column by the sign earlier spending had", async () => {
    const account = openAccount();
    const rows = (line: string) => `Date,Description,Paid out,Paid in\n${line}`;
    await account.review(rows("2026-01-01,Pay,,100.00"));
    await account.drop(rows("2026-01-02,Shop,-3.00,"));
    await account.drop(rows("2026-01-03,Reversal,3.00,"));
    expect(await account.review(rows("2026-01-04,Pay,,10.00"))).toEqual({ added: 1, corrected: 0 });
    await account.drop(rows("2026-01-05,Shop,-5.00,"));
    expect(titles().map((title) => title.slice(11).split(" ")[0])).toEqual(["+£100.00", "-£3.00", "+£3.00", "+£10.00", "-£5.00"]);
  });

  test("imports a midata file with its closing line, and one with no transactions", async () => {
    const midata = (...rows: string[]) => `\ufeffDate,Type,Merchant/Description,Debit/Credit,Balance\r\n${rows.map((row) => `${row}\r\n`).join("")}\r\nArranged overdraft limit,2026-03-04,+£0.00\r\n`;
    const { layout } = readStatement(bytes(midata("2026-03-03,DD,EXAMPLE ENERGY,-£20.00,+£80.00")), null);
    expect(await drop(midata("2026-03-03,DD,EXAMPLE ENERGY,-£20.00,+£80.00"), layout)).toMatchObject({ added: 1 });
    expect(await drop(midata(), layout)).toEqual({ added: 0, corrected: 0 });
  });

  test("is refused when a short overlap in a long file is worded differently", async () => {
    await reviewed(`${HEADER}\n2026-01-14,Coffee,-3.20\n2026-01-15,Shop,-9.99`);
    const long = [HEADER, "2026-01-14,CARD COFFEE,-3.20", "2026-01-15,CARD SHOP,-9.99", ...Array.from({ length: 20 }, (_, index) => `2026-02-${String(index + 1).padStart(2, "0")},Bus,-1.75`)].join("\n");
    await expect(drop(long, readStatement(bytes(long), null).layout)).rejects.toThrow("2 rows may already be imported");
  });

  test("is refused when dates turn ambiguous or the balance has a gap", async () => {
    const iso = layoutOf("Date,Description,Amount\n2026-01-15,Shop,-1.00");
    await expect(drop("Date,Description,Amount\n01/02/2026,Shop,-1.00", iso)).rejects.toThrow("more than one way");
    const gap = "Date,Description,Amount,Balance\n2026-01-15,A,-5.00,95.00\n2026-01-16,B,-3.00,92.00\n2026-01-17,C,-2.00,50.00\n2026-01-18,D,-2.00,48.00\n2026-01-19,E,-1.00,47.00\n2026-01-20,F,-1.00,46.00";
    await expect(drop(gap, layoutOf(gap))).rejects.toThrow("doesn't add up in 1 place");
    expect(events()).toEqual([]);
  });
});

test("transactions a later export words differently are refused until someone checks them", async () => {
  await reviewed(`${HEADER}\n2026-01-14,Coffee,-3.20\n2026-01-15,Shop,-9.99\n2026-01-16,Rent,-500.00`);
  const reworded = `${HEADER}\n2026-01-14,CARD 01 COFFEE,-3.20\n2026-01-15,CARD 01 SHOP,-9.99\n2026-01-17,Bus,-1.75`;
  await expect(drop(reworded, readStatement(bytes(reworded), null).layout)).rejects.toThrow("2 rows may already be imported");
  expect(events()).toHaveLength(3);
  await expect(drop(`${HEADER}\n2026-01-16,CARD 01 RENT,-500.00`, readStatement(bytes(reworded), null).layout)).rejects.toThrow("1 row may already be imported");
  const coincidence = `${HEADER}\n2026-01-14,Coffee,-3.20\n2026-01-14,Tea,-3.20\n2026-01-18,Bus,-1.75\n2026-01-19,Bus,-1.75`;
  expect(await drop(coincidence, readStatement(bytes(coincidence), null).layout)).toMatchObject({ added: 3 });
});

test("stores spending as negative, keeps the original cells, and logs only counts", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await reviewed('Date,Description,Category,Amount\n15/01/2026," Corner  shop ",Groceries,"-£1,005.00"\n16/01/2026,Pay,Income,£20.00');
    const [shop, pay] = events();
    expect(shop).toMatchObject({ type: "transaction:groceries", timestamp: "2026-01-15T00:00:00Z", title: "-£1,005.00 - Corner shop" });
    expect(pay).toMatchObject({ type: "transaction:credit", title: "+£20.00 - Pay" });
    expect(JSON.parse(shop?.raw_data ?? "")).toMatchObject({
      row: { Date: "15/01/2026", Description: " Corner  shop ", Category: "Groceries", Amount: "-£1,005.00" }, transaction: { amount: -10_050_000 },
    });
    const logged = log.mock.calls.flat().join("\n");
    expect(logged).toContain("+2 events");
    for (const secret of [ACCOUNT, "Corner", "1,005", "Pay"]) expect(logged).not.toContain(secret);
  } finally {
    log.mockRestore();
  }
});
