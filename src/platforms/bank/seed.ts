import type { Database } from "bun:sqlite";
import type { InboxSourceConfig } from "../../config/types";
import type { SeedContext, SeedDay, SeedSource } from "../../seed/context";
import type { Rng } from "../../seed/rng";
import { importStatement } from "./parser";
import { readStatement } from "./read";

/**
 * Two accounts at the made-up Example Bank, exported in different layouts: an
 * everyday account with separate money columns, a running balance and no
 * transaction IDs, and savings as one signed column with IDs and ISO dates.
 */

/** By inbox source name, which their transactions are stored under. */
const ACCOUNTS = { bank: "Everyday account", "bank-2": "Savings" } as const;

/** Off, like the seeded syncs, so running the service on seeded data doesn't watch folders in the inbox. */
export function seedBankAccounts(db: Database): void {
  const insert = db.prepare("INSERT INTO inbox_sources (name, config) VALUES (?, ?)");
  for (const [name, accountName] of Object.entries(ACCOUNTS)) {
    insert.run(name, JSON.stringify({ type: "local", local: name, parser: "bank", account: name, accountName, patterns: ["*.csv"], enabled: false } satisfies InboxSourceConfig));
  }
}

interface Entry {
  day: SeedDay;
  description: string;
  /** Pence; money out is negative. */
  amount: number;
  category: string;
}

const SHOPS: readonly (readonly [string, string, readonly [number, number]])[] = [
  ["Corner shop", "Groceries", [180, 2400]],
  ["Green grocer", "Groceries", [600, 4200]],
  ["Noodle bar", "Eating out", [900, 2600]],
  ["Station cafe", "Eating out", [280, 850]],
  ["City buses", "Transport", [175, 550]],
  ["Picture house", "Entertainment", [850, 1900]],
  ["Hardware store", "Shopping", [400, 6500]],
];

const money = (pence: number) => (Math.abs(pence) / 100).toFixed(2);
const grouped = (pence: number) => new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2 }).format(pence / 100);

function everydayEntries(days: readonly SeedDay[], rng: Rng): Entry[] {
  const entries: Entry[] = [];
  for (const day of days) {
    const date = Number(day.date.slice(8, 10));
    if (date === 1) entries.push({ day, description: "Rent, Example Lettings", amount: -78000, category: "Bills" });
    if (date === 3) entries.push({ day, description: "To savings", amount: -15000, category: "Transfer" });
    if (date === 28) entries.push({ day, description: "Salary, Example Ltd", amount: 214000, category: "Income" });
    if (date === 12) entries.push({ day, description: "Cash machine", amount: -4000, category: "Cash" });
    for (let visits = rng.int(0, day.isWeekend ? 3 : 2); visits > 0; visits--) {
      const [description, category, [low, high]] = rng.pick(SHOPS);
      entries.push({ day, description, amount: -rng.int(low, high), category });
    }
    // Two identical fares on one day, which an importer must keep apart.
    if (day.weekday === 5) for (let trip = 0; trip < 2; trip++) entries.push({ day, description: "City buses", amount: -175, category: "Transport" });
  }
  return entries;
}

function savingsEntries(days: readonly SeedDay[]): Entry[] {
  return days.flatMap((day): Entry[] => {
    const date = day.date.slice(8, 10);
    if (date === "03") return [{ day, description: "From everyday account", amount: 15000, category: "" }];
    if (date === "28") return [{ day, description: "Interest", amount: 100 + (day.index % 90), category: "" }];
    return [];
  });
}

function everydayCsv(entries: readonly Entry[]): string {
  let balance = 125000;
  const lines = entries.map(({ day, description, amount, category }) => {
    balance += amount;
    const [year, month, date] = day.date.split("-");
    const text = description.includes(",") ? `"${description}"` : description;
    return [`${date}/${month}/${year}`, text, category, amount < 0 ? money(amount) : "", amount > 0 ? money(amount) : "", `"${grouped(balance)}"`].join(",");
  });
  const header = "Date,Description,Category,Money out (£),Money in (£),Balance (£)";
  return ["Example Bank", "Account,Everyday account", "", header, ...lines.reverse()].join("\r\n");
}

function savingsCsv(entries: readonly Entry[]): string {
  const lines = entries.map(({ day, description, amount }, index) =>
    [`SAV${String(index + 1).padStart(6, "0")}`, day.date, description, (amount / 100).toFixed(2), "GBP"].join(";"));
  return ["Transaction ID;Date;Details;Amount;Currency", ...lines].join("\n");
}

async function importAs(ctx: SeedContext, file: string, account: keyof typeof ACCOUNTS, csv: string): Promise<void> {
  const path = ctx.writeStaged("bank", file, csv);
  const { layout, missing, questions, balance } = readStatement(new TextEncoder().encode(csv), null);
  // Savings only ever receives money, which the reader rightly asks about.
  const settled = questions.find((question) => question.id === "sign")?.options.find((option) => option.label === "Money in")?.layout ?? layout;
  if (missing.length > 0 || balance.status === "wrong") throw new Error(`The seeded ${file} doesn't read cleanly`);
  await importStatement(ctx.db, path, account, { layout: settled }, "UTC");
}

export const bankSeed: SeedSource = {
  name: "bank",
  produces: {
    bank: [
      "transaction", "transaction:bills", "transaction:cash", "transaction:credit", "transaction:entertainment",
      "transaction:food", "transaction:groceries", "transaction:shopping", "transaction:transport",
    ],
  },
  async seed(ctx) {
    await importAs(ctx, "everyday.csv", "bank", everydayCsv(everydayEntries(ctx.recentDays(365), ctx.rng("bank"))));
    await importAs(ctx, "savings.csv", "bank-2", savingsCsv(savingsEntries(ctx.days)));
  },
};
