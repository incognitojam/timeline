import { UNITS, isDateOnly } from "../platforms/bank/shared/event";

interface TransactionEvent {
  source: string;
  type: string;
  source_account?: string | null;
  title?: string | null;
  location_name?: string | null;
  raw_data: string | null;
}

export function isDateOnlyTransaction(event: Pick<TransactionEvent, "source" | "raw_data">) {
  return event.source === "amex" || isDateOnly(event);
}

const types = new Map([
  ["transaction", "Transaction"], ["transaction:food", "Eating out"],
  ["transaction:groceries", "Groceries"], ["transaction:transport", "Transport"],
  ["transaction:shopping", "Shopping"], ["transaction:bills", "Bills"],
  ["transaction:cash", "Cash"], ["transaction:health", "Health"],
  ["transaction:entertainment", "Entertainment"], ["transaction:credit", "Money in"],
  ["transaction:payment", "Card payment"], ["transaction:refund", "Refund"],
  ["transaction:topup", "Top up"],
]);

export function transactionLabel(type: string) {
  return types.get(type) ?? type;
}

const accounts = new Map([
  ["uk_retail", "Personal"], ["uk_business", "Business"], ["uk_monzo_flex", "Flex"], ["uk_rewards", "Rewards"],
]);

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

export function monzoText(value: unknown) {
  return text(value).replace(/\b(?:category|pot|merch|acc|tx|user|anonuser)_\w+\b/gi, "").replace(/\s+/g, " ").trim();
}

function read(raw: string | null) {
  try {
    return object(JSON.parse(raw ?? "{}"));
  } catch {
    return {};
  }
}

function currency(value: number, code: string) {
  if (!Number.isFinite(value) || !/^[a-z]{3}$/i.test(code)) return "";
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: code }).format(Math.abs(value));
}

function monzoRate(row: Record<string, unknown>) {
  const local = text(row.local_currency);
  const code = text(row.currency);
  if (local === code || typeof row.local_amount !== "number" || typeof row.amount !== "number" || !row.amount) return "";
  const original = currency(row.local_amount / 100, local);
  const rate = Math.abs(row.local_amount / row.amount);
  if (!original || !currency(row.amount, code) || !Number.isFinite(rate)) return "";
  return `${original} · 1 ${code} ≈ ${rate.toFixed(3)} ${local}`;
}

function fields(event: TransactionEvent, bankAccount: string | undefined, contact: string) {
  const raw = read(event.raw_data);
  const account = text(event.source_account);
  if (event.source === "amex") {
    const amount = typeof raw.Amount === "number" ? String(raw.Amount) : text(raw.Amount).replace(/[£,\s]/g, "");
    return {
      value: amount ? -Number(amount) : NaN, code: "GBP", description: text(raw.Description),
      category: text(raw.Category), extra: text(raw["Extended Details"]),
      account: account === "personal" ? "Amex Personal" : ["Amex", account].filter(Boolean).join(" "),
    };
  }
  if (event.source === "bank") {
    const row = object(raw.transaction);
    return {
      value: typeof row.amount === "number" ? row.amount / UNITS : NaN, code: text(row.currency),
      description: text(row.description), party: text(row.party), category: text(row.category),
      notes: text(row.notes), account: text(bankAccount), address: text(row.place),
    };
  }
  const merchant = object(raw.merchant);
  const description = text(raw.description);
  const typeLabel = event.type === "transaction" ? "" : types.get(event.type);
  const category = text(raw.category) || text(merchant.category);
  const legalName = monzoText(object(raw.counterparty).name);
  // A card check can be filed under someone without being a payment to them.
  const known = raw.counterparty ? contact : "";
  const tab = monzoText(object(raw.tab).name);
  return {
    value: typeof raw.amount === "number" ? raw.amount / 100 : NaN, code: text(raw.currency),
    pot: /^pot_\w+$/.test(description), description: monzoText(description),
    category: monzoText(category) || typeLabel || "",
    merchant: monzoText(merchant.name), person: known || legalName, contact: known, legalName, notes: monzoText(raw.notes),
    tab, settledTab: tab && object(raw.metadata).p2p_initiator === "tab" ? "Shared tab: " + tab : "",
    account: ["Monzo", accounts.get(account)].filter(Boolean).join(" "), rate: monzoRate(raw),
  };
}

type Fields = ReturnType<typeof fields>;

function categoryName(category: string) {
  const name = category.replace(/^(?:General Purchases|Entertainment|Travel|Business Services)-/, "").replaceAll("_", " ");
  return /^general$/i.test(name) ? "" : name.charAt(0).toUpperCase() + name.slice(1);
}

function kindOf(event: TransactionEvent, row: Fields, incoming: boolean) {
  if (event.type === "transaction:payment") return "Card payment";
  if (event.type === "transaction:refund" || (incoming && /^refund$/i.test(row.notes ?? ""))) return "Refund";
  if (/^transfers?$/i.test(row.category)) return "Transfer";
  return incoming ? "Money in" : transactionLabel(event.type);
}

/** What Monzo calls the category that an icon already stands for. */
const iconCategories = new Map([["Transfer", "Transfers"], ["Money in", "Income"]]);

function detailsFor(row: Fields, kind: string, address: string, visible: string[], hasPerson: boolean) {
  const seen = new Set([...visible, kind, iconCategories.get(kind) ?? ""].map(value => value.toLowerCase()));
  const details: { label: string; value: string }[] = [];
  function add(label: string, value?: string) {
    if (!value || seen.has(value.toLowerCase())) return;
    seen.add(value.toLowerCase());
    details.push({ label, value });
  }
  if (row.contact && row.contact !== row.legalName) add("Name on Monzo", row.legalName);
  // A tab can share its name with a category or a note, so it's listed regardless.
  if (row.tab && !visible.includes(row.settledTab)) details.push({ label: "Shared tab", value: row.tab });
  add("Address", address || row.address);
  add("Note", row.notes);
  if (!row.pot) {
    add("Description", row.description);
    add("Category", categoryName(row.category));
  }
  add("Rate", row.rate);
  add("Details", row.extra);
  if (!hasPerson && details.length === 1 && details[0].label === "Description" && row.merchant) {
    const shop = row.merchant.toLowerCase();
    const description = row.description.toLowerCase();
    if (description.startsWith(shop) && /^[\s#.,*/-]/.test(description.slice(shop.length))) return [];
  }
  return details;
}

function storedValues(row: Fields, event: TransactionEvent) {
  // All three importers prefix their stored title with a signed amount.
  const title = text(event.title);
  const match = /^([+−-])(.+?\d) (?:- |at |to |from |refund from )(.+)$/.exec(title);
  const formatted = currency(row.value, row.code);
  const amount = formatted || match?.[2] || "";
  const incoming = formatted ? row.value > 0 : match?.[1] === "+";
  const fallback = match?.[3] || title;
  return { amount, incoming, fallback: event.source === "monzo" ? monzoText(fallback) : fallback, potName: monzoText(match?.[3]) };
}

/**
 * bankAccount is the display name from inbox settings, never the internal
 * source key. contact is what Timeline calls the person it's filed under.
 */
export function describeTransaction(event: TransactionEvent, bankAccount?: string, contact = "") {
  const row = fields(event, bankAccount, contact);
  const { amount, incoming, fallback, potName } = storedValues(row, event);
  // Monzo resolves a pot ID to its name only in the stored title.
  const pot = row.pot;
  const kind = pot ? "Transfer" : kindOf(event, row, incoming);
  const direction = pot || kind === "Card payment" || !amount || row.value === 0 ? "neutral" : incoming ? "in" : "out";
  const name = row.party || row.merchant || row.contact || row.description || fallback || kind;
  const category = categoryName(row.category);
  const display = summary(row, name, kind, category, incoming, pot ? potName || "Savings pot" : "");
  const account = row.account;
  const meta = [...new Set([display.subtitle, pot ? "" : account].filter(value => value && value !== display.title))];
  return {
    title: display.title, contact: row.contact, amount, direction, category, kind, account, meta: meta.join(" · "),
    dateOnly: isDateOnlyTransaction(event),
    details: detailsFor(row, kind, event.source === "monzo" ? monzoText(event.location_name) : text(event.location_name), [display.title, ...meta], !!contact),
  } as const;
}

function summary(row: Fields, name: string, kind: string, category: string, incoming: boolean, pot: string) {
  if (pot) {
    const label = /\bpot$/i.test(pot) ? pot : pot + " pot";
    return incoming ? { title: "To " + row.account, subtitle: "From " + label }
      : { title: "To " + label, subtitle: "From " + row.account };
  }
  if (kind === "Card payment") return { title: kind, subtitle: "" };
  if (kind === "Refund") return { title: name.replace(/ REFUND$/i, ""), subtitle: kind };
  if (row.person) return { title: (incoming ? "From " : "To ") + row.person, subtitle: row.notes || row.settledTab || "" };
  return { title: name, subtitle: category };
}
