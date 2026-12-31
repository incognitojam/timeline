import { describe, expect, it } from "bun:test";
import { describeTransaction } from "./transaction";

const statement = (transaction: object) => ({
  source: "bank", type: "transaction:food", source_account: "bank-2",
  title: "-£10.00 - Old description", raw_data: JSON.stringify({ transaction }),
});

describe("transaction display", () => {
  it("prefers structured amounts and named accounts, retaining distinct wording once", () => {
    const event = statement({
      amount: -12345678900, currency: "EUR", description: "CAFE 001", party: "Cafe",
      notes: "Cafe", place: "Mill Road", category: "Eating out", time: null,
    });
    expect(describeTransaction(event, "Everyday")).toMatchObject({
      title: "Cafe", amount: "€1,234,567.89", direction: "out", dateOnly: true, meta: "Eating out · Everyday",
      details: [{ label: "Address", value: "Mill Road" }, { label: "Description", value: "CAFE 001" }],
    });
    expect(describeTransaction(event).account).toBe("");
  });

  it("handles malformed records and currencies without losing the stored amount", () => {
    for (const raw_data of [null, "{", "null", "[]", '{"transaction":{"amount":12,"currency":"??","party":{}}}']) {
      expect(describeTransaction({ ...statement({}), raw_data })).toMatchObject({
        title: "Old description", amount: "£10.00", direction: "out", details: [],
      });
    }
  });

  it("distinguishes card payments and refunds and retains the card category", () => {
    const event = { source: "amex", type: "transaction:refund", raw_data: JSON.stringify({
      Amount: "-1,234.56", Description: "Shop", Category: "General Purchases-Online Purchases",
    }) };
    expect(describeTransaction(event)).toMatchObject({
      title: "Shop", amount: "£1,234.56", direction: "in", category: "Online Purchases", dateOnly: true,
      meta: "Refund · Amex", details: [{ label: "Category", value: "Online Purchases" }],
    });
    expect(describeTransaction({ ...event, type: "transaction:payment" })).toMatchObject({
      title: "Card payment", direction: "neutral",
    });
  });

  it("hides provider IDs in the title, category and details and retains the type when useful", () => {
    const event = {
      source: "monzo", type: "transaction:food", title: "-£2.00 at merch_123",
      location_name: "acc_123", raw_data: JSON.stringify({
        category: "category_0000AbCdEfGh", description: "tx_123", counterparty: { name: "user_123" },
        merchant: { name: "merch_123" }, notes: "Lunch acc_123",
      }),
    };
    expect(describeTransaction(event)).toMatchObject({
      title: "Eating out", amount: "£2.00", meta: "Monzo", details: [{ label: "Note", value: "Lunch" }],
    });
    const shop = { ...event, raw_data: JSON.stringify({ category: "category_abc", merchant: { name: "Cafe" } }) };
    expect(describeTransaction(shop)).toMatchObject({ title: "Cafe", meta: "Eating out · Monzo", details: [] });
    expect(describeTransaction({ ...shop, type: "transaction" }).meta).toBe("Monzo");
    expect(describeTransaction({ ...event, title: "-£2.00 - pot_123", raw_data: '{"description":"pot_123"}' }))
      .toMatchObject({ title: "To Savings pot", details: [] });
  });

  it("keeps branch wording available without making it the only reason to expand", () => {
    const event = { source: "monzo", type: "transaction", raw_data: JSON.stringify({
      merchant: { name: "Cafe" }, description: "CAFE #42 Eastgate",
    }) };
    const description = { label: "Description", value: "CAFE #42 Eastgate" };
    expect(describeTransaction(event).details).toEqual([]);
    expect(describeTransaction(event, undefined, "Alice").details).toEqual([description]);
    expect(describeTransaction({ ...event, location_name: "Station Road" }).details).toContainEqual(description);
    const other = { ...event, raw_data: event.raw_data.replace("CAFE #42 Eastgate", "Lunch voucher") };
    expect(describeTransaction(other).details).toEqual([{ label: "Description", value: "Lunch voucher" }]);
  });

  it("names the contact and the shared tab, keeping Monzo's name in the details", () => {
    const payment = (amount: number, raw: object) => ({
      source: "monzo", source_account: "uk_retail", type: "transaction", raw_data: JSON.stringify({
        amount, currency: "GBP", description: "Alice Jane Example", counterparty: { name: "Alice Jane Example" },
        tab: { name: "Cabin weekend" }, metadata: { p2p_initiator: "tab" }, ...raw,
      }),
    });
    const legal = { label: "Name on Monzo", value: "Alice Jane Example" };
    const tab = { label: "Shared tab", value: "Cabin weekend" };
    expect(describeTransaction(payment(3955, {}), undefined, "Alice")).toMatchObject({
      title: "From Alice", meta: "Shared tab: Cabin weekend · Monzo Personal", details: [legal],
    });
    expect(describeTransaction(payment(-100, {}), undefined, "Alice Jane Example")).toMatchObject({ title: "To Alice Jane Example" });
    expect(describeTransaction(payment(-100, {}), undefined, "Alice Jane Example").details).not.toContainEqual(legal);
    expect(describeTransaction(payment(3955, { notes: "Thanks!" }), undefined, "Alice")).toMatchObject({
      meta: "Thanks! · Monzo Personal", details: [legal, tab],
    });
    expect(describeTransaction(payment(3955, { counterparty: { user_id: "user_1" } }), undefined, "Alice")).toMatchObject({
      title: "From Alice", meta: "Shared tab: Cabin weekend · Monzo Personal",
    });
    const refund = describeTransaction(payment(500, { notes: "Refund", tab: null }), undefined, "Alice");
    expect(refund).toMatchObject({ title: "Alice", meta: "Refund · Monzo Personal", details: [legal] });
    expect(describeTransaction(payment(-900, { counterparty: null, merchant: { name: "Shop" }, category: "groceries", tab: { name: "Groceries" } })).details)
      .toContainEqual({ label: "Shared tab", value: "Groceries" });
    const bought = payment(-900, { counterparty: null, merchant: { name: "Cafe" }, description: "CAFE", metadata: { tab_id: "tab_1" } });
    expect(describeTransaction(bought)).toMatchObject({ title: "Cafe", meta: "Monzo Personal", details: expect.arrayContaining([tab]) });
  });

  it("names a payment's category only when the icon doesn't already say it", () => {
    const paid = (type: string, category: string, amount: number) => describeTransaction({
      source: "monzo", type, raw_data: JSON.stringify({ amount, currency: "GBP", category, counterparty: { name: "Alice" }, notes: "Friday" }),
    });
    for (const [type, category, amount] of [["transaction", "transfers", -500], ["transaction:food", "eating_out", -500], ["transaction:credit", "income", 500]] as const) {
      expect(paid(type, category, amount)).toMatchObject({ meta: "Friday · Monzo", details: [] });
    }
    expect(paid("transaction:credit", "eating_out", 500).details).toEqual([{ label: "Category", value: "Eating out" }]);
  });

  it("shows the original currency and the calculated rate", () => {
    const raw_data = JSON.stringify({ amount: -500, currency: "GBP", local_amount: -625, local_currency: "USD",
      merchant: { name: "Cafe" }, category: "eating_out" });
    expect(describeTransaction({ source: "monzo", type: "transaction:food", raw_data })).toMatchObject({
      title: "Cafe", amount: "£5.00", meta: "Eating out · Monzo",
      details: [{ label: "Rate", value: "US$6.25 · 1 GBP ≈ 1.250 USD" }],
    });
  });

  it("names both directions of a pot move without inferring a pair from other credits", () => {
    const pot = (amount: number) => describeTransaction({
      source: "monzo", type: "transaction", source_account: "uk_retail", title: "-£12.00 - Holiday",
      raw_data: JSON.stringify({ amount, currency: "GBP", description: "pot_123", category: "savings" }),
    });
    expect(pot(-1200)).toMatchObject({ title: "To Holiday pot", meta: "From Monzo Personal", direction: "neutral", details: [] });
    expect(pot(1200)).toMatchObject({ title: "To Monzo Personal", meta: "From Holiday pot" });
    const credit = statement({ amount: 120000, currency: "GBP", description: "From savings" });
    expect(describeTransaction(credit)).toMatchObject({ kind: "Money in", title: "From savings", direction: "in" });
  });
});
