import { describe, expect, test } from "bun:test";
import { Database } from "../../db/sqlite";
import { initDb } from "../../db/schema";
import { extractCounterpartyIdentity, incrementalSince, storeTransactions, type MonzoTransaction } from "./parser";

function makeTx(counterparty: MonzoTransaction["counterparty"]): MonzoTransaction {
  return {
    id: "tx_0000",
    created: "2026-01-01T00:00:00Z",
    description: "test",
    amount: -500,
    currency: "GBP",
    merchant: null,
    notes: "",
    metadata: {},
    category: "general",
    is_load: false,
    settled: "2026-01-01T00:00:00Z",
    local_amount: -500,
    local_currency: "GBP",
    counterparty,
  };
}

describe("extractCounterpartyIdentity", () => {
  test("mints an identity for a stable user_ counterparty", () => {
    const result = extractCounterpartyIdentity(
      makeTx({ user_id: "user_00009abc", name: "Alice", preferred_name: "Ali" })
    );

    expect(result).not.toBeNull();
    expect(result?.identifier).toBe("monzo:user_00009abc");
    expect(result?.identity.platformId).toBe("user_00009abc");
    expect(result?.identity.displayName).toBe("Ali");
  });

  test("does not mint an identity for an ephemeral anonuser_ counterparty", () => {
    const result = extractCounterpartyIdentity(
      makeTx({ user_id: "anonuser_4d3ce2b3c7b8a637750bde", name: "Bob" })
    );

    expect(result).toBeNull();
  });

  test("returns null when there is no counterparty user_id (e.g. merchant)", () => {
    expect(extractCounterpartyIdentity(makeTx({ name: "Some Shop" }))).toBeNull();
    expect(extractCounterpartyIdentity(makeTx(undefined))).toBeNull();
  });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-01T12:00:00Z");
const RETAIL = { id: "acc_retail", type: "uk_retail" };
const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();

function testDb(): Database {
  const db = new Database(":memory:");
  initDb(db);
  return db;
}

function tx(id: string, created: string, settled = created, overrides: Partial<MonzoTransaction> = {}): MonzoTransaction {
  return { ...makeTx(undefined), id, created, settled, ...overrides };
}

describe("incrementalSince", () => {
  test("reads the whole quick window for an account with nothing stored", () => {
    expect(incrementalSince(testDb(), RETAIL, NOW)).toBe(daysAgo(89));
  });

  test("starts seven days before the newest stored transaction", () => {
    const db = testDb();
    storeTransactions(db, RETAIL, [tx("tx_a", daysAgo(30)), tx("tx_b", daysAgo(2))], new Map(), "b1");
    expect(incrementalSince(db, RETAIL, NOW)).toBe(daysAgo(9));
  });

  test("reaches back to the oldest pending transaction of the last 30 days", () => {
    const db = testDb();
    storeTransactions(db, RETAIL, [
      tx("tx_old_pending", daysAgo(40), ""),
      tx("tx_pending", daysAgo(20), ""),
      tx("tx_new", daysAgo(1)),
    ], new Map(), "b1");
    expect(incrementalSince(db, RETAIL, NOW)).toBe(new Date(NOW - 20 * DAY - 1).toISOString());
  });

  test("clamps a dormant account to the window Monzo still serves", () => {
    const db = testDb();
    storeTransactions(db, RETAIL, [tx("tx_a", daysAgo(200))], new Map(), "b1");
    expect(incrementalSince(db, RETAIL, NOW)).toBe(daysAgo(89));
  });

  test("an account sharing a type keeps its own cursor", () => {
    const db = testDb();
    const businessA = { id: "acc_business_a", type: "uk_business" };
    const businessB = { id: "acc_business_b", type: "uk_business" };
    storeTransactions(db, businessA, [tx("tx_a", daysAgo(1))], new Map(), "b1");
    storeTransactions(db, businessB, [tx("tx_b", daysAgo(40))], new Map(), "b1");
    expect(incrementalSince(db, businessA, NOW)).toBe(daysAgo(8));
    expect(incrementalSince(db, businessB, NOW)).toBe(daysAgo(47));
  });
});

describe("storeTransactions", () => {
  const row = (db: Database, id: string) => db.query<{ type: string; title: string; import_batch: string; settled: string }, [string]>(
    "SELECT type, title, import_batch, json_extract(raw_data, '$.settled') AS settled FROM events WHERE source_id = ?"
  ).get(id);

  test("updates a transaction Monzo changed and leaves an unchanged one alone", () => {
    const db = testDb();
    const pending = tx("tx_pending", daysAgo(3), "", { amount: -500 });
    const first = storeTransactions(db, RETAIL, [pending, tx("tx_same", daysAgo(2))], new Map(), "b1");
    expect(first).toMatchObject({ inserted: 2, updated: 0, skipped: 0 });

    const settled = { ...pending, settled: daysAgo(1), amount: -650, category: "groceries" };
    const second = storeTransactions(db, RETAIL, [settled, tx("tx_same", daysAgo(2)), tx("tx_new", daysAgo(0))], new Map(), "b2");
    expect(second).toMatchObject({ inserted: 1, updated: 1, skipped: 0 });
    expect(row(db, "tx_pending")).toEqual({
      type: "transaction:groceries", title: "-£6.50 - test", import_batch: "b1", settled: daysAgo(1),
    });
    expect(row(db, "tx_same")?.import_batch).toBe("b1");
    expect(row(db, "tx_new")?.import_batch).toBe("b2");

    const fts = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events_fts WHERE events_fts MATCH '\"6.50\"'").get();
    expect(fts?.n).toBe(1);
  });

  test("rejects a transaction without a valid created time and keeps the stored row", () => {
    const db = testDb();
    storeTransactions(db, RETAIL, [tx("tx_a", daysAgo(1))], new Map(), "b1");
    const broken = { ...tx("tx_a", daysAgo(1)), created: null } as unknown as MonzoTransaction;
    expect(() => storeTransactions(db, RETAIL, [tx("tx_b", daysAgo(0)), broken], new Map(), "b2")).toThrow("valid created time");
    expect(row(db, "tx_a")?.import_batch).toBe("b1");
    expect(row(db, "tx_b")).toBeNull();
  });

  test("skips declined transactions", () => {
    const db = testDb();
    const result = storeTransactions(db, RETAIL, [tx("tx_declined", daysAgo(1), "", { decline_reason: "INSUFFICIENT_FUNDS" })], new Map(), "b1");
    expect(result).toMatchObject({ inserted: 0, updated: 0, skipped: 1 });
    expect(row(db, "tx_declined")).toBeNull();
  });
});
