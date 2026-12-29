import type { StatementLayout, StatementPreview } from "@platforms/bank/shared/statement";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { InboxSourceInfo } from "../../lib/api";
import { queryKeys } from "../../lib/queries";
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
  rejected: { count: 0, reasons: [] }, added: 2, alreadyImported: 0, corrected: 0, unreadable: 0, lookalikes: 0, otherAccount: null, pdf: null,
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

function open(sources: InboxSourceInfo[], respond: (path: string, body: unknown) => Response | Promise<Response>) {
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
  fireEvent.change(screen.getByRole("combobox", { name: "Import to" }), { target: { value: "bank" } });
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
  fireEvent.input(await screen.findByLabelText("New account name"), { target: { value: "Everyday account" } });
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

it("says that only the printed total is different when every balance agrees", async () => {
  open([], () => Response.json({ ...preview(guessed), balance: { status: "ok" }, pdf: {
    table: null, tables: [], unconfirmed: [], unclearYear: [], differentTitles: [], otherTable: null,
    differences: [{ file: null, figure: "out", says: "£9.00", read: "£8.00", balancesAgree: true }],
  } }));
  expect(await screen.findByText("Only the statement’s printed total is different")).toBeInTheDocument();
  expect(screen.getByText(/It says £9.00 went out/)).toBeInTheDocument();
  expect(screen.queryByText(/missing or misread/)).not.toBeInTheDocument();
  fireEvent.input(screen.getByLabelText("New account name"), { target: { value: "Everyday account" } });
  expect(screen.getByRole("button", { name: /^Import 2 transactions to Everyday account$/ })).toBeInTheDocument();
});

const statement = [{ key: "everyday", title: "Everyday account", transactions: 2 }, { key: "holiday savings", title: "Holiday savings", transactions: 1 }, { key: "bills", title: "Bills", transactions: 0 }];
const ofPdf = (table: string, overrides: Partial<StatementPreview["pdf"]> = {}): StatementPreview =>
  ({ ...preview(guessed), pdf: { table, tables: statement, differences: [], unconfirmed: [], unclearYear: [], differentTitles: [], otherTable: null, ...overrides } });
const tab = (name: RegExp) => screen.getByRole("tab", { name });

it("reads another of a PDF's accounts when its tab is chosen, and says when the statement disagrees", async () => {
  const sent: unknown[] = [];
  open([], (_, body) => {
    const table = (body as FormData).get("table");
    sent.push(table);
    return Response.json(table === null ? ofPdf("everyday")
      : ofPdf(String(table), { differences: [{ file: null, figure: "out", says: "£9.00", read: "£8.00", balancesAgree: false }], unclearYear: ["example.pdf"] }));
  });
  expect(await screen.findByRole("tab", { selected: true })).toHaveAccessibleName("Everyday account, 2 transactions");
  // Arrow keys move along the tabs and read nothing until one is pressed.
  tab(/Everyday/).focus();
  fireEvent.keyDown(tab(/Everyday/), { key: "ArrowRight" });
  expect(tab(/Holiday/)).toHaveFocus();
  fireEvent.keyDown(tab(/Holiday/), { key: "End" });
  fireEvent.keyDown(tab(/Bills/), { key: "ArrowRight" });
  expect(tab(/Everyday/)).toHaveFocus();
  expect(sent).toEqual([null]);
  fireEvent.click(tab(/Holiday/));
  expect(tab(/Holiday/)).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByText(/It says £9.00 went out, but the transactions read come to £8.00/)).toBeInTheDocument();
  expect(screen.getByText(/missing or misread/)).toBeInTheDocument();
  expect(screen.getByText("Check the year")).toBeInTheDocument();
  expect(sent).toEqual([null, "holiday savings"]);
});

it("imports a PDF's accounts one after another, and none of them twice", async () => {
  const imported: unknown[] = [];
  let readFor: unknown;
  open([account("bank", "Everyday account"), account("bank-2", "Holiday savings")], (path, body) => {
    if (path.includes("/api/jobs/")) return Response.json({ job: { id: 7, status: "succeeded", result: { eventsAdded: 2 } } });
    if (path.includes("/api/jobs")) return Response.json({ jobs: [] });
    const form = body as FormData;
    if (path.endsWith("/import")) {
      imported.push([form.get("table"), form.get("source")]);
      return Response.json({ success: true, jobId: 7, filename: "timeline-upload-1-00000000.csv", message: "" });
    }
    readFor = form.get("source");
    return Response.json(ofPdf(String(form.get("table") ?? "everyday")));
  });
  const importTo = async (source: string, label: string) => {
    fireEvent.change(await screen.findByRole("combobox", { name: "Import to" }), { target: { value: source } });
    // Choosing an account reads the files again.
    await waitFor(() => expect(readFor).toBe(source));
    const button = await screen.findByRole("button", { name: `Import 2 transactions to ${label}` });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
  };
  await importTo("bank", "Everyday account");
  expect(await screen.findByText(/2 transactions added to Everyday account/)).toBeInTheDocument();
  expect(tab(/Everyday account, imported/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^Import/ })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("button", { name: "Next: Holiday savings" })).toHaveFocus());
  fireEvent.click(screen.getByRole("button", { name: "Next: Holiday savings" }));
  expect(tab(/Holiday/)).toHaveFocus();
  // The account picked for the last one isn't carried over.
  expect(await screen.findByRole("combobox", { name: "Import to" })).toHaveDisplayValue("Choose an account");
  expect(tab(/Holiday/)).toHaveFocus();
  expect(screen.getByRole("button", { name: /^Import 2 transactions$/ })).toBeDisabled();
  // A finished one shows what was imported, and nothing to import it with.
  fireEvent.click(tab(/Everyday/));
  expect(screen.getByText(/added to Everyday account/)).toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  fireEvent.click(tab(/Holiday/));
  await importTo("bank-2", "Holiday savings");
  // An account without transactions isn't waited for.
  expect(await screen.findByText("Import complete")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Import another" })).toBeInTheDocument();
  expect(imported).toEqual([["everyday", "bank"], ["holiday savings", "bank-2"]]);
});

it("doesn't send you back to an account in a PDF that had nothing new", async () => {
  open([account("bank", "Everyday account"), account("bank-2", "Holiday savings")], (path, body) => {
    if (path.includes("/api/jobs/")) return Response.json({ job: { id: 7, status: "succeeded", result: { eventsAdded: 2 } } });
    if (path.includes("/api/jobs")) return Response.json({ jobs: [] });
    if (path.endsWith("/import")) return Response.json({ success: true, jobId: 7, filename: "timeline-upload-1-00000000.csv", message: "" });
    const [table, source] = ["table", "source"].map(field => (body as FormData).get(field));
    return Response.json({ ...ofPdf(String(table ?? "everyday")), ...(source === "bank" ? { added: 0, alreadyImported: 2 } : {}) });
  });
  fireEvent.change(await screen.findByRole("combobox", { name: "Import to" }), { target: { value: "bank" } });
  expect(await screen.findByText(/nothing new to import/)).toBeInTheDocument();
  fireEvent.click(tab(/Holiday/));
  expect(tab(/Everyday account, imported/)).toBeInTheDocument();
  fireEvent.change(await screen.findByRole("combobox", { name: "Import to" }), { target: { value: "bank-2" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Import 2 transactions to Holiday savings" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Import 2 transactions to Holiday savings" }));
  expect(await screen.findByText("Import complete")).toBeInTheDocument();
});

it("isn't misled by an account whose name JavaScript also uses", async () => {
  const tables = [{ key: "constructor", title: "Constructor", transactions: 2 }, { key: "tostring", title: "ToString", transactions: 1 }];
  open([], () => Response.json(ofPdf("constructor", { tables })));
  expect(await screen.findByRole("tab", { selected: true })).toHaveAccessibleName("Constructor, 2 transactions");
  fireEvent.click(tab(/ToString/));
  fireEvent.click(tab(/Constructor/));
  expect(await screen.findByLabelText("New account name")).toBeInTheDocument();
  expect(tab(/Constructor/)).toHaveAccessibleName("Constructor, 2 transactions");
});

it("ticks an account as up to date only for the account it is imported to", async () => {
  let release = () => {};
  const waiting: string[] = [];
  open([account("bank", "Everyday account"), account("bank-2", "Joint account")], async (_, body) => {
    const [table, source] = ["table", "source"].map(field => (body as FormData).get(field));
    if (waiting.includes(String(source))) await new Promise<void>(resolve => { release = resolve; });
    return Response.json({ ...ofPdf(String(table ?? "everyday")), ...(source === "bank" ? { added: 0, alreadyImported: 2 } : {}) });
  });
  const importTo = async (source: string) => fireEvent.change(await screen.findByRole("combobox", { name: "Import to" }), { target: { value: source } });
  await importTo("bank");
  expect(await screen.findByText(/nothing new to import/)).toBeInTheDocument();
  fireEvent.click(tab(/Holiday/));
  fireEvent.click(tab(/Everyday/));
  // Looking again says nothing new about it.
  expect(await screen.findByRole("combobox", { name: "Import to" })).toHaveDisplayValue("Choose an account");
  expect(tab(/Everyday account, imported/)).toBeInTheDocument();
  // Another account doesn't have it, and until that is known nothing says it does.
  waiting.push("bank-2");
  await importTo("bank-2");
  expect(tab(/Everyday/)).toHaveAccessibleName("Everyday account, 2 transactions");
  release();
  await waitFor(() => expect(screen.getByRole("button", { name: "Import 2 transactions to Joint account" })).toBeEnabled());
  expect(tab(/Everyday/)).toHaveAccessibleName("Everyday account, 2 transactions");
  fireEvent.click(tab(/Holiday/));
  expect(tab(/Everyday/)).toHaveAccessibleName("Everyday account, 2 transactions");
  // Leaving before the answer comes isn't an answer either.
  fireEvent.click(tab(/Everyday/));
  waiting.push("bank");
  await importTo("bank");
  fireEvent.click(tab(/Holiday/));
  expect(tab(/Everyday/)).toHaveAccessibleName("Everyday account, 2 transactions");
  release();
});

it("asks whether PDFs, or the account chosen, are for different accounts", async () => {
  open([account("bank", "Holiday savings")], (_, body) => Response.json((body as FormData).get("source") === null
    ? ofPdf("everyday", { table: null, tables: [], differentTitles: ["Everyday Account", "Savings Account"] })
    : ofPdf("everyday", { otherTable: { saved: "Holiday savings", read: "Everyday account" } })));
  expect(await screen.findByText("These PDFs may be for different accounts")).toBeInTheDocument();
  expect(screen.getByText(/“Everyday Account” and “Savings Account”/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Import 2 transactions anyway" })).toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Import to" }), { target: { value: "bank" } });
  expect(await screen.findByText("Is Holiday savings the right account?")).toBeInTheDocument();
  expect(screen.getByText(/“Holiday savings”.*“Everyday account”/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Import 2 transactions to Holiday savings anyway" })).toBeInTheDocument();
});

it("asks again when only its order says that an account is the same one", async () => {
  open([account("bank", "Holiday savings")], () => Response.json(ofPdf("everyday", { otherTable: { saved: "Savings (1)", read: "Savings (1)" } })));
  expect(await screen.findByText(/“Savings \(1\)”, but only their order tells/)).toBeInTheDocument();
  expect(screen.queryByText(/and this is/)).not.toBeInTheDocument();
});

it("says nothing about an account until the files have been read for it", async () => {
  let release = () => {};
  const rows = [{ day: "2026-01-15", time: null, description: "Station cafe", amount: "-£3.95" }];
  const answers: Record<string, Partial<StatementPreview>> = {
    bank: { ...ofPdf("everyday", { otherTable: { saved: "Holiday savings", read: "Everyday account" } }), otherAccount: "Joint account", lookalikes: 2, columnsChanged: true, currencyInFile: false, added: 1, alreadyImported: 1 },
    "bank-2": { added: 0, alreadyImported: 2 },
  };
  open([account("bank", "Savings"), account("bank-2", "Bills"), account("bank-3", "Other")], async (_, body) => {
    const source = String((body as FormData).get("source"));
    if (source === "bank-3" || source === "bank-2") await new Promise<void>(resolve => { release = resolve; });
    return Response.json({ ...ofPdf("everyday"), ...answers[source], sample: rows });
  });
  const importTo = async (source: string) => fireEvent.change(await screen.findByRole("combobox", { name: "Import to" }), { target: { value: source } });
  const button = () => screen.getByRole("button", { name: /^Import/ });
  await importTo("bank");
  expect(await screen.findByText("Is Savings the right account?")).toBeInTheDocument();
  expect(button()).toHaveTextContent("Import 1 transaction to Savings anyway");
  const isQuiet = (label: string) => {
    for (const said of [/right account/, /last read/, /already/, /may be repeats/, /differ from the last/, /nothing new/, /No currency/, /new transactions/]) expect(screen.queryByText(said)).not.toBeInTheDocument();
    expect(screen.getByText("Station cafe")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "2 transactions" })).toBeInTheDocument();
    expect(button()).toHaveTextContent(`Import to ${label}`);
    expect(button()).toBeDisabled();
  };
  await importTo("bank-2");
  isQuiet("Bills");
  release();
  expect(await screen.findByText(/nothing new to import/)).toBeInTheDocument();
  await importTo("bank-3");
  isQuiet("Other");
  release();
  await waitFor(() => expect(button()).toBeEnabled());
  expect(button()).toHaveTextContent("Import 2 transactions to Other");
});

it("tells the import which doubts were on screen, and shows any there are now", async () => {
  const sent: unknown[] = [];
  let changed = false;
  open([account("bank", "Joint account")], (path, body) => {
    if (path.endsWith("/import")) {
      sent.push((body as FormData).getAll("doubts"));
      changed = true;
      return Response.json({ error: "Something has changed since you checked these transactions. Check them again." }, { status: 409 });
    }
    // Another page has since imported the account's other table, which is now the one read for it unasked.
    const table = String((body as FormData).get("table") ?? (changed ? "holiday savings" : "everyday"));
    return Response.json(ofPdf(table, { unclearYear: ["example.pdf"], otherTable: changed && table === "everyday" ? { saved: "Holiday savings", read: "Everyday account" } : null }));
  });
  fireEvent.change(await screen.findByRole("combobox", { name: "Import to" }), { target: { value: "bank" } });
  const press = async () => {
    await waitFor(() => expect(screen.getByRole("button", { name: "Import 2 transactions to Joint account anyway" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /^Import 2/ }));
  };
  await press();
  expect(await screen.findByText(/Check them again/)).toBeInTheDocument();
  expect(screen.queryByText("Reading…")).not.toBeInTheDocument();
  expect(await screen.findByText(/last read from “Holiday savings”/)).toBeInTheDocument();
  expect(tab(/Everyday/)).toHaveAttribute("aria-selected", "true");
  await press();
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent).toEqual([[expect.stringContaining("example.pdf")], [expect.stringContaining("example.pdf"), expect.stringContaining("Holiday savings")]]);
});

it("finds an account that was made somewhere else after the files were read", async () => {
  const [sources, setSources] = createSignal([account("bank", "Everyday account")]);
  const client = new QueryClient();
  const invalidate = client.invalidateQueries.bind(client);
  vi.spyOn(client, "invalidateQueries").mockImplementation((filters, options) => {
    if (JSON.stringify(filters?.queryKey) === JSON.stringify(queryKeys.inboxSources())) setSources([account("bank", "Everyday account"), account("bank-2", "Fresh")]);
    return invalidate(filters, options);
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/api/inbox/sources")) return Response.json({ error: 'A source named "bank-2" already exists', field: "name" }, { status: 409 });
    const isFresh = (init?.body as FormData).get("source") === "bank-2";
    return Response.json(ofPdf("everyday", { otherTable: isFresh ? { saved: "Holiday savings", read: "Everyday account" } : null }));
  });
  render(() => <QueryClientProvider client={client}><BankImport sources={sources()} back={() => {}} refresh={async () => {}} /></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText("Statements to import"), { target: { files: [new File(["x"], "statement.pdf")] } });
  fireEvent.change(await screen.findByRole("combobox", { name: "Import to" }), { target: { value: "new account" } });
  fireEvent.input(await screen.findByLabelText("New account name"), { target: { value: "Fresh" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Import 2 transactions to Fresh" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Import 2 transactions to Fresh" }));
  expect(await screen.findByText(/Your accounts have changed/)).toBeInTheDocument();
  expect(await screen.findByText("Is Fresh the right account?")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Import 2 transactions to Fresh anyway" })).toBeInTheDocument();
});

it("offers the only account of a PDF that doesn't have the one wanted", async () => {
  open([], () => Response.json({ error: "It doesn’t have the table this account is read from.", table: null, tables: [statement[1]] }, { status: 400 }));
  expect(await screen.findByRole("tab", { name: /Holiday/ })).toHaveAttribute("aria-selected", "false");
  expect(screen.getByRole("alert")).toHaveTextContent("doesn’t have the table");
});

it("offers a PDF's other accounts when the first has nothing to read", async () => {
  open([], (_, body) => (body as FormData).get("table") === null
    ? Response.json({ error: "It has headings but no transactions.", table: "everyday", tables: statement }, { status: 400 })
    : Response.json(ofPdf("holiday savings")));
  expect(await screen.findByRole("alert")).toHaveTextContent("no transactions");
  expect(tab(/Everyday/)).toHaveAttribute("aria-selected", "true");
  fireEvent.click(tab(/Holiday/));
  expect(await screen.findByLabelText("New account name")).toBeInTheDocument();
});
