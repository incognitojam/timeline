import { assignColumn, COLUMN_ROLE_LABELS, COLUMN_ROLES, type ColumnRole, doubts, type PdfPreview, type PdfTableOption, type StatementLayout, type StatementPreview, tooLarge } from "@platforms/bank/shared/statement";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import { batch, createMemo, createSignal, For, Index, type JSX, onCleanup, Show } from "solid-js";
import ImportScreen, { FileChooser } from "../../components/ImportScreen";
import { ApiError, importBankStatement, type InboxSourceInfo, InboxSourceSaveError, type Job, previewBankStatement, waitForJob } from "../../lib/api";
import { dateActivityQueryKey } from "../../lib/dateActivityQueries";
import { invalidateTimelineEventQueries, queryKeys, useSaveInboxSource } from "../../lib/queries";
import { buildTimelineUrl } from "../../lib/routes";
import { importedDay, summarizeInboxJob, waitForScan } from "../../lib/sync-jobs";
import { IconCheck, IconWarning } from "../../ui/icons";
import SegmentedControl from "../../ui/SegmentedControl";

const PARSER = "bank";
const fieldClass = "rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50";
const primaryClass = "rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50";
const linkClass = "text-primary hover:underline disabled:opacity-50";

const longDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const shortDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const onDay = (format: Intl.DateTimeFormat, day: string) => format.format(new Date(`${day}T00:00:00Z`));
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

const titleList = new Intl.ListFormat("en-GB");
const currencyNames = new Intl.DisplayNames("en-GB", { type: "currency" });
const CURRENCIES = Intl.supportedValuesOf("currency");

interface Outcome {
  account: string;
  added: number;
  corrected: number;
  pending: number;
  leftOut: string[];
  latest?: { date: string; eventId: number };
}

/** The account choice that asks for a new name; an inbox source's name can't hold a space. */
export const STATEMENT_EXTENSIONS = [".csv", ".tsv", ".txt", ".pdf"];
const NEW_ACCOUNT = "new account";

function Warning(props: { children: JSX.Element }) {
  return (
    <div role="alert" class="mt-4 flex gap-2 rounded-lg border border-yellow-400/40 bg-yellow-400/10 p-3">
      <IconWarning class="mt-0.5 size-4 shrink-0 text-yellow-600" aria-hidden="true" />
      <div class="min-w-0 space-y-1">{props.children}</div>
    </div>
  );
}

/** The decisions only the owner can make, each settled by one press. */
function Questions(props: { preview: StatementPreview; disabled: boolean; choose: (layout: StatementLayout) => void }) {
  return (
    <For each={props.preview.questions}>{question => (
      <fieldset class="mt-5">
        <legend class="font-medium">{question.text}</legend>
        <div class="mt-2 grid gap-2 sm:grid-cols-2">
          <For each={question.options}>{option => (
            <button type="button" disabled={props.disabled} onClick={() => props.choose(option.layout)}
              class="rounded-lg border border-border bg-card p-3 text-left enabled:hover:border-primary enabled:hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <span class="block font-medium">{option.label}</span>
              <Show when={option.detail}>{detail => <span class="block text-muted-foreground">{detail()}</span>}</Show>
            </button>
          )}</For>
        </div>
      </fieldset>
    )}</For>
  );
}

/** What each of the file's columns holds, and how its dates and amounts are written. */
function Columns(props: { preview: StatementPreview; layout: StatementLayout; choose: (layout: StatementLayout) => void }) {
  const layout = () => props.layout;
  const roleOf = (column: string) => COLUMN_ROLES.find(role => layout().roles[role] === column);
  return (
    <div class="mt-2 divide-y divide-border rounded-lg border border-border">
      <For each={layout().columns}>{column => (
        <label class="flex items-center gap-3 px-3 py-2">
          <span class="min-w-0 flex-1">
            <span class="block truncate font-medium">{column}</span>
            <span class="block truncate text-xs text-muted-foreground">{props.preview.examples[column]?.join(" · ") || "Empty"}</span>
          </span>
          <select class={`${fieldClass} w-40 shrink-0 sm:w-48`} value={roleOf(column) ?? ""}
            onChange={event => props.choose(assignColumn(layout(), column, (event.currentTarget.value || null) as ColumnRole | null))}>
            <option value="" selected={!roleOf(column)}>Not used</option>
            <For each={COLUMN_ROLES}>{role => <option value={role} selected={roleOf(column) === role}>{COLUMN_ROLE_LABELS[role]}</option>}</For>
          </select>
        </label>
      )}</For>
      <Show when={props.preview.datesNeedOrder && layout().dateOrder}>{order => (
        <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <span class="font-medium">Dates are written</span>
          <SegmentedControl label="Dates are written" value={order()} onChange={dateOrder => props.choose({ ...layout(), dateOrder })}
            options={[{ value: "dmy", label: "Day first" }, { value: "mdy", label: "Month first" }] as const} />
        </div>
      )}</Show>
      <Show when={layout().roles.amount !== undefined && !props.preview.questions.some(question => question.id === "sign")}>
        <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <span class="font-medium">Negative amounts are</span>
          <SegmentedControl label="Negative amounts are" value={layout().negativeIs ?? "out"}
            onChange={value => props.choose({ ...layout(), negativeIs: value, balanceOwed: null })}
            options={[{ value: "out", label: "Money out" }, { value: "in", label: "Money in" }] as const} />
        </div>
      </Show>
      <Show when={!props.preview.currencyInFile}>
        <label class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <span class="font-medium">Currency</span>
          <select class={`${fieldClass} w-full sm:w-64`} value={layout().currency ?? ""}
            onChange={event => props.choose({ ...layout(), currency: event.currentTarget.value, decimal: null })}>
            <For each={CURRENCIES}>{code => <option value={code} selected={code === layout().currency}>{code} {currencyNames.of(code)}</option>}</For>
          </select>
        </label>
      </Show>
    </div>
  );
}

function Sample(props: { preview: StatementPreview }) {
  return (
    <table class="mt-3 w-full border-collapse">
      <thead class="text-left text-xs">
        <tr class="border-b border-border">
          <th class="py-1.5 font-medium">Date</th>
          <th class="font-medium">{COLUMN_ROLE_LABELS[props.preview.layout.roles.party === undefined ? "description" : "party"]}</th>
          <th class="text-right font-medium">Amount</th>
        </tr>
      </thead>
      <tbody>
        <For each={props.preview.sample}>{row => (
          <tr class="border-b border-border">
            <td class="whitespace-nowrap py-1.5 pr-3 align-top sm:py-2">{onDay(shortDay, row.day)}<Show when={row.time}>{time => <span class="text-muted-foreground"> {time()}</span>}</Show></td>
            <td class="w-full py-1.5 pr-3 wrap-anywhere sm:py-2">{row.description}</td>
            <td class="whitespace-nowrap py-1.5 text-right align-top tabular-nums sm:py-2">{row.amount}</td>
          </tr>
        )}</For>
      </tbody>
    </table>
  );
}

/** Which transactions the sample is, when it isn't all of them. */
function sampleCaption({ sample, transactions, added, balance }: StatementPreview): string | null {
  if (balance.status === "wrong") return `Transactions around ${balance.first.place}`;
  const all = added > 0 ? added : transactions;
  return sample.length < all ? `${sample.length} of ${all.toLocaleString("en-GB")}${added > 0 && added < transactions ? " new" : ""} transactions` : null;
}

function Rejected(props: { rejected: StatementPreview["rejected"] }) {
  return (
    <Warning>
      <p class="font-medium">{count(props.rejected.count, "row")} can’t be read and won’t be imported</p>
      <ul>
        <For each={props.rejected.reasons}>{item => (
          <li class="wrap-anywhere">{item.reason}: {item.places.join(", ")}{item.count > item.places.length ? ` and ${item.count - item.places.length} more` : ""}</li>
        )}</For>
      </ul>
    </Warning>
  );
}

/** Files the import goes on without, each with why. */
function LeftOut(props: { files: StatementPreview["files"]["unusable"] }) {
  return (
    <Warning>
      <p class="font-medium">{count(props.files.length, "file")} can’t be used and will be left out</p>
      <ul>
        <For each={props.files}>{file => <li class="wrap-anywhere">{file.name}: {file.reason}</li>}</For>
      </ul>
    </Warning>
  );
}

const DIFFERENCE = {
  in: (says: string, read: string) => `It says ${says} came in, but the transactions read come to ${read}.`,
  out: (says: string, read: string) => `It says ${says} went out, but the transactions read come to ${read}.`,
  balance: (says: string, read: string) => `It says the balance changed by ${says}, but the transactions read change it by ${read}.`,
  opening: (says: string, read: string) => `It says the balance began at ${says}, but the transactions read begin from ${read}.`,
  closing: (says: string, read: string) => `It says the balance ended at ${says}, but the last one read is ${read}.`,
};

/** What a PDF's own figures say about how it was read. */
function PdfChecks(props: { pdf: PdfPreview }) {
  const Differences = (list: { items: PdfPreview["differences"] }) => (
    <ul>
      <For each={list.items}>{item => <li class="wrap-anywhere">{item.file ? `${item.file}: ` : ""}{DIFFERENCE[item.figure](item.says, item.read)}</li>}</For>
    </ul>
  );
  const unexplained = () => props.pdf.differences.filter(item => !item.balancesAgree);
  const totalsOnly = () => props.pdf.differences.filter(item => item.balancesAgree);
  return (
    <>
      <Show when={props.pdf.differentTitles.length > 0}>
        <Warning>
          <p class="font-medium">These PDFs may be for different accounts</p>
          <p class="wrap-anywhere">Their titles are {titleList.format(props.pdf.differentTitles.map(title => `“${title}”`))}. If the bank only renamed the account, carry on. If not, choose each account’s PDFs on their own, or their transactions will be mixed.</p>
        </Warning>
      </Show>
      <Show when={unexplained().length > 0}>
        <Warning>
          <p class="font-medium">The transactions don’t match the statement’s own figures</p>
          <Differences items={unexplained()} />
          <p>Some may be missing or misread. Compare them with the PDF before importing.</p>
        </Warning>
      </Show>
      <Show when={totalsOnly().length > 0}>
        <Warning>
          <p class="font-medium">Only the statement’s printed total is different</p>
          <Differences items={totalsOnly()} />
          <p>The balance after every transaction agrees, so none seem to be missing. The statement may leave some out of its total.</p>
        </Warning>
      </Show>
      <Show when={props.pdf.unclearYear.length > 0}>
        <Warning>
          <p class="font-medium">Check the year</p>
          <p class="wrap-anywhere">{props.pdf.unclearYear.join(", ")} {props.pdf.unclearYear.length === 1 ? "gives" : "give"} dates without a year, and they could be in more than one.</p>
        </Warning>
      </Show>
      <Show when={props.pdf.unconfirmed.length > 0}>
        <Warning>
          <p class="font-medium">Nothing shows whether {props.pdf.unconfirmed.length === 1 ? "this PDF was" : "these PDFs were"} read in full</p>
          <p class="wrap-anywhere">{props.pdf.unconfirmed.join(", ")} {props.pdf.unconfirmed.length === 1 ? "gives" : "give"} no totals or balances to check every transaction against. Compare the transactions with the PDF before importing.</p>
        </Warning>
      </Show>
    </>
  );
}

const PANEL = "statement-account";
const tabId = (index: number) => `${PANEL}-${index}`;

/** The accounts in a PDF, each read and imported on its own. Arrow keys move along them without reading any. */
function AccountTabs(props: { tables: PdfTableOption[]; current: string | null; isDone: (key: string) => boolean; disabled: boolean; choose: (key: string) => void }) {
  const move = (event: KeyboardEvent & { currentTarget: HTMLElement }) => {
    const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")];
    const at = tabs.findIndex(tab => tab === document.activeElement);
    const to = event.key === "ArrowRight" ? at + 1 : event.key === "ArrowLeft" ? at - 1 : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    tabs[(to + tabs.length) % tabs.length]?.focus();
  };
  const isStop = (index: number) => index === Math.max(0, props.tables.findIndex(table => table.key === props.current));
  return (
    <div role="tablist" aria-label="Accounts in this statement" class="flex flex-wrap gap-x-5 border-b border-border" onKeyDown={move}>
      {/* Each reading lists them anew, and a tab made anew would lose the keyboard. */}
      <Index each={props.tables}>{(table, index) => (
        <button type="button" role="tab" id={tabId(index)} aria-label={`${table().title}, ${props.isDone(table().key) ? "imported" : count(table().transactions, "transaction")}`}
          aria-controls={PANEL} aria-selected={table().key === props.current} tabIndex={isStop(index) ? 0 : -1}
          disabled={props.disabled} onClick={() => { if (table().key !== props.current) props.choose(table().key); }}
          class="flex items-center gap-1.5 border-b-2 border-transparent py-3 text-left text-muted-foreground enabled:hover:text-primary aria-selected:border-primary aria-selected:font-medium aria-selected:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span class="wrap-anywhere">{table().title}</span>
          <Show when={props.isDone(table().key)} fallback={<span class="min-w-4 text-center text-xs tabular-nums">{table().transactions.toLocaleString("en-GB")}</span>}>
            <IconCheck class="size-4 shrink-0 text-primary" />
          </Show>
        </button>
      )}</Index>
    </div>
  );
}

const between = (gap: StatementPreview["gaps"][number]) =>
  gap.after === gap.before ? `on ${onDay(longDay, gap.after)}` : `between ${onDay(longDay, gap.after)} and ${onDay(longDay, gap.before)}`;

/** What to know before importing: doubts first, then what is left out or already there. */
function Notes(props: { preview: StatementPreview; account: string; firstImport: boolean }) {
  const facts = () => {
    const { alreadyImported, added, corrected, unreadable, pending, declined, skippedLines, repeated, files } = props.preview;
    const chosen = files.used + files.empty.length + files.unusable.length;
    return [
      files.empty.length > 0 && `${files.empty.length} of the ${chosen} files ${files.empty.length === 1 ? "has" : "have"} no transactions`,
      repeated > 0 && `${count(repeated, "row")} repeated in more than one file, counted once`,
      alreadyImported > 0 && added > 0 && `${added.toLocaleString("en-GB")} new, ${alreadyImported.toLocaleString("en-GB")} already imported`,
      alreadyImported > 0 && added === 0 && "All already imported",
      corrected > 0 && `This changes ${count(corrected, "transaction")} already in ${props.account}${corrected > alreadyImported ? ", including ones from other files" : ""}`,
      corrected > 0 && unreadable > 0 && `${count(unreadable, "earlier transaction")} can’t be read this way and will stay as ${unreadable === 1 ? "it is" : "they are"}`,
      pending > 0 && `${count(pending, "pending transaction")} left out. Import a later statement to add ${pending === 1 ? "it" : "them"}`,
      declined > 0 && `${declined} declined, left out`,
      props.firstImport && !props.preview.currencyInFile && `No currency is named, so amounts are read as ${props.preview.layout.currency}. Change columns to pick another`,
      skippedLines > 0 && `Skipped ${skippedLines === 1 ? "1 line that isn’t a transaction" : `${skippedLines} lines that aren’t transactions`}`,
    ].filter(fact => typeof fact === "string");
  };
  return (
    <>
      <Show when={props.preview.otherAccount !== null || props.preview.columnsMatch !== null || props.preview.pdf?.otherTable}>
        <Warning>
          <p class="font-medium">Is {props.account || "a new account"} the right account?</p>
          <Show when={props.preview.otherAccount}>{other => (
            <p>{other()} already has most of these transactions from the same dates. Importing them to {props.account || "a new account"} would add them a second time.</p>
          )}</Show>
          <Show when={props.preview.otherAccount === null && props.preview.columnsMatch}>{other => (
            <p>These columns are different from its earlier files and the same as {other()}’s.</p>
          )}</Show>
          <Show when={props.preview.pdf?.otherTable}>{other => (
            <p class="wrap-anywhere">It was last read from “{other().saved}”, {other().saved === other().read
              ? "but only their order tells these accounts apart, and it can change. Check that these are its transactions."
              : <>and this is “{other().read}”. Importing both would mix their transactions.</>}</p>
          )}</Show>
        </Warning>
      </Show>
      <Show when={props.preview.lookalikes > 0}>
        <Warning>
          <p class="font-medium">{count(props.preview.lookalikes, "transaction")} may be repeats</p>
          <p>They have the same date and amount as others but a different description or balance. Compare them before importing.</p>
        </Warning>
      </Show>
      <Show when={props.preview.balance.status === "wrong" ? props.preview.balance : null}>{balance => (
        <Warning>
          <p class="font-medium">The balance doesn’t add up{balance().breaks > 1 ? ` in ${balance().breaks} places` : ""}</p>
          <p class="wrap-anywhere">On {onDay(longDay, balance().first.day)} ({balance().first.place}) it should be {balance().first.expected}, but the file says {balance().first.found}.</p>
          <p>If the amounts around it look right, a transaction may be missing from the file. If they look wrong, change the columns.</p>
        </Warning>
      )}</Show>
      <Show when={props.preview.gaps.length > 0}>
        <Warning>
          <p class="font-medium">A statement may be missing</p>
          <p>The balance changes {props.preview.gaps.map(between).join(", and ")}, but none of these files say why.</p>
        </Warning>
      </Show>
      <Show when={props.preview.pdf}>{pdf => <PdfChecks pdf={pdf()} />}</Show>
      <Show when={props.preview.rejected.count > 0}><Rejected rejected={props.preview.rejected} /></Show>
      <Show when={facts().length > 0}>
        <ul class="mt-3 text-muted-foreground"><For each={facts()}>{fact => <li>{fact}</li>}</For></ul>
      </Show>
    </>
  );
}

/** How many transactions, from when, and what they come to. */
function Summary(props: { preview: StatementPreview }) {
  return (
    <div class="mt-4">
      <Show when={props.preview.from}>{from => (
        <div class="flex flex-wrap items-baseline gap-x-3">
          <h3 class="text-lg font-medium">{count(props.preview.transactions, "transaction")}{props.preview.files.used > 1 ? ` from ${props.preview.files.used} files` : ""}</h3>
          <p class="text-muted-foreground">
            {onDay(shortDay, from())}<Show when={props.preview.to !== from() && props.preview.to}>{to => <> – {onDay(shortDay, to())}</>}</Show>
          </p>
        </div>
      )}</Show>
      <For each={props.preview.totals}>{total => (
        <p class="mt-1 flex gap-5 text-muted-foreground">
          <span><span class="font-medium tabular-nums text-foreground">{total.in}</span> in</span>
          <span><span class="font-medium tabular-nums text-foreground">{total.out}</span> out</span>
        </p>
      )}</For>
    </div>
  );
}

/** The account to import into: one there already, or a new one's name. */
function Destination(props: {
  accounts: InboxSourceInfo[]; choice: string; naming: boolean; name: string;
  /** The name typed is one of an account there already. */
  existing: boolean;
  choose: (choice: string) => void; rename: (name: string) => void;
}) {
  let field: HTMLDivElement | undefined;
  /** Swaps the two fields, and keeps a keyboard in the one that replaces the other. */
  const swap = (choice: string) => {
    props.choose(choice);
    queueMicrotask(() => field?.querySelector<HTMLElement>("select, input")?.focus());
  };
  return (
    <div ref={field} class="min-w-0 flex-[1_1_14rem]">
      <Show when={props.naming} fallback={
        <label class="font-medium">Import to
          <select aria-label="Import to" class={`${fieldClass} mt-1 block w-full font-normal`} value={props.choice}
            onChange={event => (event.currentTarget.value === NEW_ACCOUNT ? swap : props.choose)(event.currentTarget.value)}>
            <option value="" disabled selected={!props.choice}>Choose an account</option>
            <For each={props.accounts}>{item => <option value={item.name} selected={props.choice === item.name}>{item.account}</option>}</For>
            <option value={NEW_ACCOUNT}>New account</option>
          </select>
        </label>
      }>
        <div class="flex justify-between gap-3">
          <label for="new-bank-account" class="font-medium">New account name</label>
          <Show when={props.accounts.length > 0}><button type="button" class={linkClass} onClick={() => swap("")}>Use existing</button></Show>
        </div>
        <input id="new-bank-account" class={`${fieldClass} mt-1 block w-full`} autocomplete="off" maxLength={60} placeholder="Such as Everyday account"
          value={props.name} onInput={event => props.rename(event.currentTarget.value)} />
        <Show when={props.existing}><p class="mt-1 text-muted-foreground">Adds to the account you already have.</p></Show>
      </Show>
    </div>
  );
}

/** What an import did, and what can follow it: another account in the same PDF, or other files. */
function Imported(props: { outcome: Outcome; next: PdfTableOption | undefined; busy: boolean; choose: (key: string) => void; again: () => void }) {
  return (
    <>
      <p role="status" class="mt-4 flex items-center gap-2 rounded-lg bg-card p-4">
        <IconCheck class="size-5 shrink-0 text-primary" />
        <span class="min-w-0">
          {[props.outcome.added > 0 && `${count(props.outcome.added, "transaction")} added to ${props.outcome.account}`, props.outcome.corrected > 0 && `${count(props.outcome.corrected, "transaction")} updated`]
            .filter(Boolean).join(", ") || "Everything was already imported"}.
        </span>
      </p>
      <Show when={props.outcome.pending > 0}>
        <p class="mt-3 text-muted-foreground">{count(props.outcome.pending, "pending transaction")} left out. Import a later statement to add {props.outcome.pending === 1 ? "it" : "them"}.</p>
      </Show>
      <Show when={props.outcome.leftOut.length > 0}>
        <p class="mt-3 text-muted-foreground wrap-anywhere">Left out because {props.outcome.leftOut.length === 1 ? "it" : "they"} couldn’t be used: {props.outcome.leftOut.join(", ")}.</p>
      </Show>
      <div class="mt-4 flex flex-wrap items-center gap-4">
        <Show when={props.next} fallback={<button type="button" class={primaryClass} onClick={props.again}>Import another</button>}>{next => (
          <button type="button" class={`${primaryClass} wrap-anywhere`} disabled={props.busy} onClick={() => props.choose(next().key)}>Next: {next().title}</button>
        )}</Show>
        <Show when={props.outcome.latest}>{latest => <a class={linkClass} href={buildTimelineUrl(latest())}>View {onDay(longDay, latest().date)}</a>}</Show>
      </div>
    </>
  );
}

/** What was read, without anything that depends on the account it was read for. */
const forNoAccount = (data: StatementPreview): StatementPreview => ({
  ...data, added: 0, alreadyImported: 0, corrected: 0, unreadable: 0, lookalikes: 0, otherAccount: null, columnsChanged: false, columnsMatch: null, currencyInFile: true,
  pdf: data.pdf && { ...data.pdf, otherTable: null },
});

/** Why one file's import failed. A job covers the account's whole folder, where files that were refused earlier may still be waiting. */
function failureOf(job: Job, filename: string): string | null {
  if (job.status !== "succeeded") return summarizeInboxJob(job).message;
  const errors = Array.isArray(job.result?.errors) ? job.result.errors.map(String) : [];
  return errors.find(message => message.startsWith(filename))?.slice(`${filename}: `.length) ?? null;
}

export default function BankImport(props: {
  takeSharedFiles?: () => File[];
  /** The account to import into, or undefined to name one here. */
  source?: InboxSourceInfo;
  /** Every inbox source, bank accounts or not. */
  sources: InboxSourceInfo[];
  back: () => void;
  refresh: () => Promise<void>;
}) {
  const client = useQueryClient();
  const save = useSaveInboxSource();
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const [shared, setShared] = createSignal(props.takeSharedFiles?.());
  const [chosen, setChosen] = createSignal<{ files: File[]; id: string }>();
  const [choice, setChoice] = createSignal(props.takeSharedFiles && !props.source ? NEW_ACCOUNT : "");
  const [name, setName] = createSignal("");
  /** The account picked in a PDF that has several, or null for the one it is read from unasked. */
  const [table, setTable] = createSignal<string | null>(null);
  const [chosenLayout, setChosenLayout] = createSignal<{ layout: StatementLayout; source: string | null }>();
  const [editing, setEditing] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  /** What has been imported from the chosen files, by the account's key in the PDF, or "" for files with one account. */
  const [done, setDone] = createSignal<ReadonlyMap<string, Outcome>>(new Map());
  /** Accounts in the PDF that had nothing new for the account last chosen for them. */
  const [upToDate, setUpToDate] = createSignal<string[]>([]);

  const accounts = () => props.sources.filter(item => item.parser === PARSER && item.enabled);
  const naming = () => accounts().length === 0 || choice() === NEW_ACCOUNT;
  /** The account this screen was opened for. Once it has its own from a PDF, the others there are for other accounts. */
  const own = () => (done().size > 0 ? undefined : props.source);
  const outcome = (): Outcome | undefined => done().get(table() ?? "");
  const source = createMemo(() => own() ??
    accounts().find(item => naming() ? item.account?.toLowerCase() === name().trim().toLowerCase() : item.name === choice()));
  const account = () => source()?.account ?? (naming() ? name().trim() : "");
  const sourceName = () => source()?.name ?? null;
  /** Columns chosen before the account was don't override the ones that account already has. */
  const layout = () => {
    const picked = chosenLayout();
    return picked && picked.source === sourceName() ? picked.layout : null;
  };
  const query = createQuery(() => {
    const selection = chosen();
    return {
      queryKey: ["bankStatementPreview", selection?.id, sourceName(), layout(), table()] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        if (!selection) throw new Error("No statement chosen");
        return previewBankStatement({ files: selection.files, source: sourceName(), layout: layout(), table: table() }, signal);
      },
      // Keep the last reading on screen while a correction is read, or as much of it as holds while another account's is.
      placeholderData: (previous: StatementPreview | undefined, before: { queryKey: readonly unknown[] } | undefined) => {
        if (!previous || before?.queryKey[1] !== selection?.id || ![before?.queryKey[4], previous.pdf?.table].includes(table())) return undefined;
        return before?.queryKey[2] === sourceName() ? previous : forNoAccount(previous);
      },
      enabled: selection !== undefined && !busy() && !outcome(),
      retry: false,
      gcTime: 0,
    };
  });
  // Asking for data that isn't there yet would take the whole page away until it is, and the keyboard's place with it.
  const preview = () => (chosen() && query.isSuccess ? query.data : undefined);
  /** What is on screen isn't for the account or columns now chosen. */
  const isRereading = () => query.isPlaceholderData || query.isFetching;
  /** What a refusal says about the PDF, so that another of its accounts can be chosen. */
  const refused = () => (chosen() && query.error instanceof ApiError ? query.error.body as { tables?: PdfTableOption[]; table?: string | null } : undefined);
  /** The accounts in the PDFs, when there are several. They stay while another is read or has been imported. */
  const found = createMemo<{ id?: string; tables: PdfTableOption[] }>(before => {
    const id = chosen()?.id;
    const tables = preview() ? preview()?.pdf?.tables ?? [] : refused()?.tables;
    return { id, tables: tables ?? (before.id === id ? before.tables : []) };
  }, { tables: [] });
  const tables = () => found().tables;
  const current = () => table() ?? preview()?.pdf?.table ?? refused()?.table ?? null;
  /** Whether the open account has nothing new for the one chosen, or null when none is. Until the files are read for it, it might. */
  const nothingNew = () => (!account() || outcome() ? null : preview() !== undefined && !isRereading() && !undecided() && !action());
  const isDone = (key: string) => done().has(key) || ((key === current() ? nothingNew() : null) ?? upToDate().includes(key));
  const next = () => tables().find(item => item.transactions > 0 && !isDone(item.key));
  const finished = () => outcome() !== undefined && !next();
  const chosenFile = () => {
    const files = shared() ?? chosen()?.files;
    if (!files) return undefined;
    return files.length === 1 ? files[0] : { name: `${files.length} files selected`, size: files.reduce((total, file) => total + file.size, 0) };
  };
  /** A correction still being read, so another one made meanwhile adds to it. */
  const latestLayout = (data: StatementPreview) => (query.isPlaceholderData ? layout() : null) ?? data.layout;
  const undecided = () => (preview()?.missing.length ?? 0) > 0 || (preview()?.questions.length ?? 0) > 0;
  const columnsOpen = () => editing() || (preview()?.missing.length ?? 0) > 0;

  function reset() {
    chooseTable(null);
    setChosen(undefined);
    setDone(new Map());
    setUpToDate([]);
  }

  /** Each account in a PDF is asked for afresh, so none goes to the one picked for another. */
  const chooseTable = (key: string | null) => batch(() => {
    const [left, isNothing] = [current(), nothingNew()];
    if (left && isNothing !== null) setUpToDate(before => [...before.filter(item => item !== left), ...(isNothing ? [left] : [])]);
    setTable(key);
    setChoice("");
    setName("");
    setChosenLayout(undefined);
    setEditing(false);
    setError("");
  });

  function select(files: FileList | File[]) {
    if (busy() || !files.length || (outcome() && tables().length === 0)) return;
    const refused = tooLarge(Array.from(files, file => ({ size: file.size, pdf: file.name.toLowerCase().endsWith(".pdf") })));
    if (refused) {
      setError(refused);
      return;
    }
    if (done().size > 0 || upToDate().length > 0) reset();
    setError("");
    setTable(null);
    setChosenLayout(undefined);
    setEditing(false);
    setShared(undefined);
    setChosen({ files: Array.from(files), id: crypto.randomUUID() });
  }

  function choose(next: StatementLayout) {
    setError("");
    setChosenLayout({ layout: next, source: sourceName() });
  }

  /** Opens the account after the one just imported, with the keyboard on its tab. */
  function chooseNext(key: string) {
    chooseTable(key);
    document.getElementById(tabId(tables().findIndex(item => item.key === key)))?.focus();
  }

  const action = () => {
    const data = preview();
    if (!data || undecided()) return null;
    const verb = data.added > 0
      ? `Import ${count(data.added, "transaction")}${data.corrected > 0 ? ` and update ${data.corrected}` : ""}`
      : data.corrected > 0 ? `Update ${count(data.corrected, "transaction")}` : null;
    if (!verb) return null;
    return `${verb}${account() ? ` ${data.added > 0 ? "to" : "in"} ${account()}` : ""}${doubts(data).length > 0 ? " anyway" : ""}`;
  };

  /** Adds the account as a watched folder, named without the account so logs never show it. */
  async function addAccount(): Promise<InboxSourceInfo> {
    const taken = new Set(props.sources.flatMap(item => [item.name, item.local, item.sourceAccount]));
    let next = PARSER;
    for (let n = 2; taken.has(next); n++) next = `${PARSER}-${n}`;
    const saved = await save.mutateAsync({ name: next, fields: { type: "local", local: next, parser: PARSER, account: account(), enabled: true } }).catch(error => {
      // The folder's name was picked here, so it is only taken when the list of accounts is an old one.
      if (error instanceof InboxSourceSaveError && error.field === "name") throw new Error("Your accounts have changed since you opened this page. Check these transactions again.");
      throw error;
    });
    await waitForScan(saved.name, controller.signal);
    return saved;
  }

  async function submit() {
    const selection = chosen();
    const data = preview();
    if (!selection || !data || busy() || isRereading() || !action() || !account()) return;
    const key = data.pdf?.table ?? null;
    setBusy(true);
    setError("");
    try {
      const target = source() ?? await addAccount();
      const queued = await importBankStatement({ files: selection.files, source: target.name, account: target.account ?? "", layout: data.layout, table: key }, data);
      if (!queued.jobId) throw new Error(queued.message);
      const job = await waitForJob(queued.jobId, { signal: controller.signal });
      const failure = failureOf(job, queued.filename ?? "");
      if (failure) throw new Error(failure);
      const number = (value: unknown) => typeof value === "number" ? value : 0;
      setTable(key);
      setDone(before => new Map(before).set(key ?? "", {
        account: target.account ?? "",
        added: number(job.result?.eventsAdded),
        corrected: number(job.result?.eventsUpdated),
        pending: data.pending,
        leftOut: data.files.unusable.map(file => file.name),
        latest: importedDay(job.result?.latestEvent),
      }));
      invalidateTimelineEventQueries(client);
      void client.invalidateQueries({ queryKey: dateActivityQueryKey() });
      await props.refresh();
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : "Import failed. Check Activity in Sync.");
      // Stay on this table, even if the account has since been read from another.
      setTable(key);
      // What the import would do may have changed, and may be why it was refused.
      void client.invalidateQueries({ queryKey: queryKeys.inboxSources() });
      void client.invalidateQueries({ queryKey: ["bankStatementPreview"] });
    } finally {
      setBusy(false);
    }
    // The button that was pressed has gone, so a keyboard carries on from the one for the next account.
    if (outcome() && next()) document.querySelector<HTMLElement>(`#${PANEL} button`)?.focus();
  }

  return (
    <ImportScreen icon={PARSER} title={finished() ? "Import complete" : "Import bank statements"} subtitle={(tables().length > 0 ? own() : props.source)?.account ?? undefined}
      busy={busy()} back={props.back} onDrop={select}>
      <Show when={!outcome() || tables().length > 0}>
        <FileChooser chosen={chosenFile()} disabled={busy()} onSelect={select} label="Statements to import" accept={STATEMENT_EXTENSIONS.join(",")} multiple
          prompt="Drop one account’s statements here" button="Choose files"
          hint="CSVs or PDFs from any bank Timeline doesn’t already sync. Overlapping dates are fine. You’ll check them before anything is saved." />
      </Show>
      <Show when={shared()}>{files => (
        <button type="button" class="mt-4 rounded-full bg-primary px-5 py-3 font-medium text-primary-foreground"
          onClick={() => select(files())}>Preview statements</button>
      )}</Show>
      <Show when={tables().length > 0}>
        <AccountTabs tables={tables()} current={current()} isDone={isDone} disabled={busy()} choose={chooseTable} />
      </Show>
      <div {...(tables().length > 0 ? { role: "tabpanel", id: PANEL, "aria-labelledby": tabId(Math.max(0, tables().findIndex(item => item.key === current()))) } : {})}>
        <Show when={outcome()} fallback={
          <form onSubmit={event => { event.preventDefault(); void submit(); }}>
            <Show when={chosen() && query.isError}>
              <p role="alert" class="mt-4 text-destructive">{query.error instanceof ApiError ? query.error.message : "Couldn’t read these files."}</p>
            </Show>
            <Show when={chosen() && query.isPending}><p role="status" class="mt-4 text-muted-foreground">Reading…</p></Show>
            <Show when={preview()}>{data => (
              <fieldset disabled={busy()} class="contents">
                <Show when={data().files.unusable.length > 0}><LeftOut files={data().files.unusable} /></Show>
                <Questions preview={data()} disabled={query.isPlaceholderData} choose={choose} />
                <Show when={data().missing.length > 0}>
                  <p role="alert" class="mt-5 font-medium">Choose which column holds the {data().missing.join(" and the ")}.</p>
                </Show>
                <Show when={!undecided()}>
                  <Notes preview={data()} account={account()} firstImport={source() === undefined} />
                  <Summary preview={data()} />
                  <Show when={data().sample.length > 0}><Sample preview={data()} /></Show>
                </Show>
                <div class="mt-2 flex flex-wrap items-baseline justify-end gap-x-3">
                  <div class="mr-auto text-xs text-muted-foreground">
                    <Show when={!undecided() && sampleCaption(data())}>{text => <p>{text()}</p>}</Show>
                    <Show when={data().columnsChanged && !data().columnsMatch && layout() === null}><p>Columns differ from the last import.</p></Show>
                  </div>
                  <Show when={data().missing.length === 0}>
                    <button type="button" class={`${linkClass} shrink-0`} aria-expanded={columnsOpen()} onClick={() => setEditing(!editing())}>
                      {columnsOpen() ? "Hide columns" : "Change columns"}
                    </button>
                  </Show>
                </div>
                <Show when={columnsOpen()}><Columns preview={data()} layout={latestLayout(data())} choose={choose} /></Show>
                <Show when={!undecided() || !own()}>
                  <div class="mt-3 flex flex-wrap items-end gap-3 border-t border-border pt-3 sm:mt-5 sm:pt-4">
                    <Show when={!own()}>
                      <Destination accounts={accounts()} choice={choice()} naming={naming()} name={name()} existing={source() !== undefined}
                        choose={value => { setError(""); setChoice(value); }} rename={value => { setError(""); setName(value); }} />
                    </Show>
                    <Show when={!undecided()}>
                      <Show when={action() ?? (query.isPlaceholderData && `Import${account() && ` to ${account()}`}`)} fallback={<p class="font-medium">There’s nothing new to import.</p>}>{label => (
                        <button type="submit" class={`${primaryClass} min-h-10 w-full max-w-full wrap-anywhere sm:w-auto`} disabled={busy() || isRereading() || !account()}>
                          {busy() ? "Importing…" : label()}
                        </button>
                      )}</Show>
                    </Show>
                  </div>
                </Show>
              </fieldset>
            )}</Show>
            <Show when={error()}><p role="alert" class="mt-4 text-destructive">{error()}</p></Show>
          </form>
        }>{result => <Imported outcome={result()} next={next()} busy={busy()} choose={chooseNext} again={reset} />}</Show>
      </div>
    </ImportScreen>
  );
}
