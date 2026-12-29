import type { StatementLayout, StatementPreview } from "@platforms/bank/shared/statement";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import type { InboxSourceInfo } from "../../lib/api";
import BankImport from "./BankImport";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const guessed: StatementLayout = {
  columns: ["Date", "Type", "Details", "Amount"], header: true, roles: { date: "Date", description: "Type", amount: "Amount" },
  dateOrder: null, hasTimes: null, decimal: ".", negativeIs: "out", plusIsIn: false, moneyOutNegative: null, balanceOwed: false, currency: "GBP", statuses: {},
};
const preview = (layout: StatementLayout): StatementPreview => ({
  layout, examples: {}, files: { used: 1, empty: [], unusable: [] }, columnsChanged: false, columnsMatch: null, missing: [], questions: [], currencyInFile: true, datesNeedOrder: false,
  skippedLines: 0, repeated: 0, totals: [], gaps: [], transactions: 2, from: "2026-01-15", to: "2026-01-16", sample: [], balance: { status: "none" }, pending: 0, declined: 0,
  rejected: { count: 0, reasons: [] }, added: 2, alreadyImported: 0, corrected: 0, unreadable: 0, lookalikes: 0, otherAccount: null,
});
const source = { name: "bank", parser: "bank", account: "Everyday account", enabled: true } as InboxSourceInfo;

it("keeps a column change made while the one before it is still being read", async () => {
  const sent: (StatementLayout | null)[] = [];
  let release = () => {};
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const text = (init?.body as FormData).get("layout");
    const layout = typeof text === "string" ? JSON.parse(text) as StatementLayout : null;
    sent.push(layout);
    if (sent.length === 2) await new Promise<void>(resolve => { release = resolve; });
    return Response.json(preview(layout ?? guessed));
  });
  const client = new QueryClient();
  render(() => <QueryClientProvider client={client}><BankImport source={source} sources={[source]} back={() => {}} refresh={async () => {}} /></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText("Statements to import"), { target: { files: [new File(["x"], "statement.csv")] } });
  fireEvent.click(await screen.findByRole("button", { name: "Change columns" }));
  fireEvent.change(screen.getByRole("combobox", { name: /Type/ }), { target: { value: "category" } });
  await waitFor(() => expect(sent).toHaveLength(2));
  fireEvent.change(screen.getByRole("combobox", { name: /Details/ }), { target: { value: "description" } });
  release();
  await waitFor(() => expect(sent.at(-1)?.roles).toEqual({ date: "Date", category: "Type", description: "Details", amount: "Amount" }));
});

const account = (name: string, label: string, overrides: Partial<InboxSourceInfo> = {}) =>
  ({ name, local: name, sourceAccount: name, parser: "bank", account: label, enabled: true, ...overrides }) as InboxSourceInfo;

function open(sources: InboxSourceInfo[], respond: (path: string, body: unknown) => Response) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => respond(String(input), init?.body));
  render(() => <QueryClientProvider client={new QueryClient()}><BankImport sources={sources} back={() => {}} refresh={async () => {}} /></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText("Statements to import"), { target: { files: [new File(["x"], "statement.csv")] } });
}

it("goes back to an account's own columns when it is chosen after a correction", async () => {
  const sent: { source: unknown; layout: unknown }[] = [];
  open([account("bank", "Everyday account")], (_, body) => {
    const form = body as FormData;
    sent.push({ source: form.get("source"), layout: form.get("layout") });
    return Response.json(preview(guessed));
  });
  fireEvent.click(await screen.findByRole("button", { name: "Change columns" }));
  fireEvent.change(screen.getByRole("combobox", { name: /Type/ }), { target: { value: "category" } });
  await waitFor(() => expect(sent.at(-1)?.layout).not.toBeNull());
  fireEvent.change(screen.getByRole("combobox", { name: "Account" }), { target: { value: "bank" } });
  await waitFor(() => expect(sent.at(-1)).toEqual({ source: "bank", layout: null }));
});

it("adds a new account beside a disabled one, and isn't failed by older files still waiting", async () => {
  const created: string[] = [];
  const checked: unknown[] = [];
  open([account("bank", "Old account", { enabled: false })], (path, body) => {
    if (path.endsWith("/api/inbox/sources")) {
      created.push((JSON.parse(String(body)) as { name: string }).name);
      return Response.json(account("bank-2", "Everyday account"));
    }
    if (path.includes("/api/jobs/")) return Response.json({ job: { id: 7, status: "succeeded", result: { filesProcessed: 1, eventsAdded: 2, errors: ["A file: 1 row can't be read."] } } });
    if (path.includes("/api/jobs")) return Response.json({ jobs: [{ id: 6, status: "succeeded" }] });
    if (path.endsWith("/import")) checked.push((body as FormData).get("added"), (body as FormData).get("corrected"));
    if (path.endsWith("/import")) return Response.json({ success: true, jobId: 7, filename: "timeline-upload-1-00000000.csv", message: "" });
    return Response.json(preview(guessed));
  });
  fireEvent.input(await screen.findByLabelText("Account name"), { target: { value: "Everyday account" } });
  fireEvent.click(screen.getByRole("button", { name: /^Import 2 transactions/ }));
  expect(await screen.findByText("Import complete")).toBeInTheDocument();
  expect(created).toEqual(["bank-2"]);
  expect(checked).toEqual(["2", "0"]);
});

it("works out the decimal mark again for another currency", async () => {
  const sent: (StatementLayout | null)[] = [];
  open([], (_, body) => {
    const text = (body as FormData).get("layout");
    sent.push(typeof text === "string" ? JSON.parse(text) as StatementLayout : null);
    return Response.json({ ...preview(guessed), currencyInFile: false });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Change columns" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Currency" }), { target: { value: "KWD" } });
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ currency: "KWD", decimal: null }));
});
