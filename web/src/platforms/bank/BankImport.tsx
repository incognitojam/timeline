import { assignColumn, MAX_STATEMENT_BYTES, COLUMN_ROLE_LABELS, COLUMN_ROLES, type ColumnRole, type StatementLayout, type StatementPreview } from "@platforms/bank/shared/statement";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, type JSX, onCleanup, Show } from "solid-js";
import ImportScreen, { FileChooser } from "../../components/ImportScreen";
import { ApiError, importBankStatement, type InboxSourceInfo, previewBankStatement, waitForJob } from "../../lib/api";
import { dateActivityQueryKey } from "../../lib/dateActivityQueries";
import { invalidateTimelineEventQueries, useSaveInboxSource } from "../../lib/queries";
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
export const STATEMENT_EXTENSIONS = [".csv", ".tsv", ".txt"];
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

/** A heading for what was read, naming the file's own columns when they are called something else. */
function ReadFrom(props: { preview: StatementPreview; label: string; roles: ColumnRole[]; right?: boolean }) {
  const columns = () => props.roles.flatMap(role => props.preview.layout.roles[role] ?? []);
  return (
    <th class={`py-1.5 align-top font-medium ${props.right ? "text-right" : "pr-3"}`}>
      {props.label}
      <Show when={columns().some(column => column.toLowerCase() !== props.label.toLowerCase())}>
        <For each={columns()}>{column => <span class={`block max-w-36 truncate font-normal text-muted-foreground ${props.right ? "ml-auto" : ""}`} title={column}>{column}</span>}</For>
      </Show>
    </th>
  );
}

function Sample(props: { preview: StatementPreview }) {
  const described = (): ColumnRole[] => props.preview.layout.roles.party === undefined ? ["description"] : ["party"];
  const caption = () => {
    const { sample, transactions, added, balance } = props.preview;
    if (balance.status === "wrong") return `Transactions around ${balance.first.file ? `${balance.first.file} ` : ""}line ${balance.first.line}`;
    const all = added > 0 ? added : transactions;
    return sample.length < all ? `${sample.length} of the ${all.toLocaleString("en-GB")}${added > 0 && added < transactions ? " new" : ""} transactions` : null;
  };
  return (
    <table class="mt-3 w-full border-collapse">
      <Show when={caption()}>{text => <caption class="caption-bottom pt-2 text-left text-xs text-muted-foreground">{text()}</caption>}</Show>
      <thead class="text-left text-xs">
        <tr class="border-b border-border">
          <ReadFrom preview={props.preview} label="Date" roles={["date", "time"]} />
          <ReadFrom preview={props.preview} label={COLUMN_ROLE_LABELS[described()[0]]} roles={described()} />
          <ReadFrom preview={props.preview} label="Amount" roles={["amount", "moneyOut", "moneyIn"]} right />
        </tr>
      </thead>
      <tbody>
        <For each={props.preview.sample}>{row => (
          <tr class="border-b border-border">
            <td class="whitespace-nowrap py-2 pr-3 align-top">{onDay(shortDay, row.day)}<Show when={row.time}>{time => <span class="text-muted-foreground"> {time()}</span>}</Show></td>
            <td class="w-full py-2 pr-3 wrap-anywhere">{row.description}</td>
            <td class="whitespace-nowrap py-2 text-right align-top tabular-nums">{row.amount}</td>
          </tr>
        )}</For>
      </tbody>
    </table>
  );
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

const between = (gap: StatementPreview["gaps"][number]) =>
  gap.after === gap.before ? `on ${onDay(longDay, gap.after)}` : `between ${onDay(longDay, gap.after)} and ${onDay(longDay, gap.before)}`;

/** How the files were read, in the order someone checks it: how many, when, then what's left out. */
function Reading(props: { preview: StatementPreview; account: string; firstImport: boolean }) {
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
      <Show when={props.preview.otherAccount !== null || props.preview.columnsMatch !== null}>
        <Warning>
          <p class="font-medium">Is {props.account || "a new account"} the right account?</p>
          <Show when={props.preview.otherAccount} fallback={
            <p>These columns are different from its earlier files and the same as {props.preview.columnsMatch}’s.</p>
          }>{other => (
            <p>{other()} already has most of these transactions from the same dates. Importing them to {props.account || "a new account"} would add them a second time.</p>
          )}</Show>
        </Warning>
      </Show>
      <Show when={props.preview.lookalikes > 0}>
        <Warning>
          <p class="font-medium">{count(props.preview.lookalikes, "transaction")} may be repeats</p>
          <p>They have the same date and amount as others but a different description. Check the description column before importing.</p>
        </Warning>
      </Show>
      <Show when={props.preview.balance.status === "wrong" ? props.preview.balance : null}>{balance => (
        <Warning>
          <p class="font-medium">The balance doesn’t add up{balance().breaks > 1 ? ` in ${balance().breaks} places` : ""}</p>
          <p class="wrap-anywhere">On {onDay(longDay, balance().first.day)} ({balance().first.file ? `${balance().first.file}, ` : ""}line {balance().first.line}) it should be {balance().first.expected}, but the file says {balance().first.found}.</p>
          <p>If the amounts around it look right, a transaction may be missing from the file. If they look wrong, change the columns.</p>
        </Warning>
      )}</Show>
      <Show when={props.preview.gaps.length > 0}>
        <Warning>
          <p class="font-medium">A statement may be missing</p>
          <p>The balance changes {props.preview.gaps.map(between).join(", and ")}, but none of these files say why.</p>
        </Warning>
      </Show>
      <Show when={props.preview.rejected.count > 0}><Rejected rejected={props.preview.rejected} /></Show>
      <Show when={props.preview.from}>{from => (
        <h3 class="mt-5 text-base font-medium">
          {count(props.preview.transactions, "transaction")}{props.preview.files.used > 1 ? ` from ${props.preview.files.used} files` : ""}, {onDay(longDay, from())}
          <Show when={props.preview.to !== from() && props.preview.to}>{to => <> to {onDay(longDay, to())}</>}</Show>
        </h3>
      )}</Show>
      <For each={props.preview.totals}>{total => <p class="mt-1 font-medium">{total.out} out, {total.in} in</p>}</For>
      <ul class="mt-1 space-y-0.5 text-muted-foreground">
        <Show when={props.preview.balance.status === "ok" && props.preview.gaps.length === 0}>
          <li class="flex items-center gap-1"><IconCheck class="size-4 text-primary" aria-hidden="true" /> The amounts add up to the balance</li>
        </Show>
        <For each={facts()}>{fact => <li>{fact}</li>}</For>
      </ul>
      <Show when={props.preview.sample.length > 0}><Sample preview={props.preview} /></Show>
    </>
  );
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
  const [chosenLayout, setChosenLayout] = createSignal<{ layout: StatementLayout; source: string | null }>();
  const [editing, setEditing] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [outcome, setOutcome] = createSignal<Outcome>();

  const accounts = () => props.sources.filter(item => item.parser === PARSER && item.enabled);
  const naming = () => accounts().length === 0 || choice() === NEW_ACCOUNT;
  const source = createMemo(() => props.source ??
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
      queryKey: ["bankStatementPreview", selection?.id, sourceName(), layout()] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        if (!selection) throw new Error("No statement chosen");
        return previewBankStatement({ files: selection.files, source: sourceName(), layout: layout() }, signal);
      },
      // Keep the last reading on screen while a correction to the same files is read.
      placeholderData: (previous: StatementPreview | undefined, before: { queryKey: readonly unknown[] } | undefined) =>
        before?.queryKey[1] === selection?.id ? previous : undefined,
      enabled: selection !== undefined && !busy() && !outcome(),
      retry: false,
      gcTime: 0,
    };
  });
  const preview = () => (chosen() && !query.isError ? query.data : undefined);
  const chosenFile = () => {
    const files = shared() ?? chosen()?.files;
    if (!files) return undefined;
    return files.length === 1 ? files[0] : { name: `${files.length} files selected`, size: files.reduce((total, file) => total + file.size, 0) };
  };
  /** A correction still being read, so another one made meanwhile adds to it. */
  const latestLayout = (data: StatementPreview) => (query.isPlaceholderData ? layout() : null) ?? data.layout;
  const undecided = () => (preview()?.missing.length ?? 0) > 0 || (preview()?.questions.length ?? 0) > 0;
  const columnsOpen = () => editing() || (preview()?.missing.length ?? 0) > 0;
  /** Columns the table doesn't show: the rest that were read, and those that weren't. */
  const otherColumns = () => {
    const { columns = [], roles = {} } = preview()?.layout ?? {};
    const shown = [roles.date, roles.time, roles.party ?? roles.description, roles.amount, roles.moneyOut, roles.moneyIn];
    const read = Object.values(roles).filter(column => !shown.includes(column));
    const unused = columns.filter(column => !Object.values(roles).includes(column));
    return [read.length > 0 && `Also read: ${read.join(", ")}.`, unused.length > 0 && `Not used: ${unused.join(", ")}.`].filter(Boolean).join(" ");
  };

  function reset() {
    setChosen(undefined);
    setChoice("");
    setName("");
    setChosenLayout(undefined);
    setEditing(false);
    setError("");
    setOutcome(undefined);
  }

  function select(files: FileList | File[]) {
    if (busy() || outcome() || !files.length) return;
    if (Array.from(files).reduce((total, file) => total + file.size, 0) > MAX_STATEMENT_BYTES) {
      setError("Choose files smaller than 10 MB in total.");
      return;
    }
    setError("");
    setChosenLayout(undefined);
    setEditing(false);
    setShared(undefined);
    setChosen({ files: Array.from(files), id: crypto.randomUUID() });
  }

  function choose(next: StatementLayout) {
    setError("");
    setChosenLayout({ layout: next, source: sourceName() });
  }

  const action = () => {
    const data = preview();
    if (!data || undecided()) return null;
    const verb = data.added > 0
      ? `Import ${count(data.added, "transaction")}${data.corrected > 0 ? ` and update ${data.corrected}` : ""}`
      : data.corrected > 0 ? `Update ${count(data.corrected, "transaction")}` : null;
    if (!verb) return null;
    const doubtful = data.balance.status === "wrong" || data.otherAccount !== null || data.columnsMatch !== null || data.lookalikes > 0;
    return `${verb}${account() ? ` ${data.added > 0 ? "to" : "in"} ${account()}` : ""}${doubtful ? " anyway" : ""}`;
  };

  /** Adds the account as a watched folder, named without the account so logs never show it. */
  async function addAccount(): Promise<InboxSourceInfo> {
    const taken = new Set(props.sources.flatMap(item => [item.name, item.local, item.sourceAccount]));
    let next = PARSER;
    for (let n = 2; taken.has(next); n++) next = `${PARSER}-${n}`;
    const saved = await save.mutateAsync({ name: next, fields: { type: "local", local: next, parser: PARSER, account: account(), enabled: true } });
    await waitForScan(saved.name, controller.signal);
    return saved;
  }

  async function submit() {
    const selection = chosen();
    const data = preview();
    if (!selection || !data || busy() || !action() || !account()) return;
    setBusy(true);
    setError("");
    try {
      const target = source() ?? await addAccount();
      const queued = await importBankStatement({ files: selection.files, source: target.name, account: target.account ?? "", layout: data.layout }, data);
      if (!queued.jobId) throw new Error(queued.message);
      const job = await waitForJob(queued.jobId, { signal: controller.signal });
      // The job covers the account's whole folder, where files that were refused earlier may still be waiting.
      const failure = Array.isArray(job.result?.errors) ? job.result.errors.find(message => String(message).startsWith(queued.filename ?? "")) : undefined;
      if (job.status !== "succeeded") throw new Error(summarizeInboxJob(job).message);
      if (failure) throw new Error(String(failure).slice(`${queued.filename}: `.length));
      const number = (value: unknown) => typeof value === "number" ? value : 0;
      setOutcome({
        account: target.account ?? "",
        added: number(job.result?.eventsAdded),
        corrected: number(job.result?.eventsUpdated),
        pending: data.pending,
        leftOut: data.files.unusable.map(file => file.name),
        latest: importedDay(job.result?.latestEvent),
      });
      invalidateTimelineEventQueries(client);
      void client.invalidateQueries({ queryKey: dateActivityQueryKey() });
      await props.refresh();
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : "Import failed. Check Activity in Sync.");
      // What the import would do may have changed, and may be why it was refused.
      void client.invalidateQueries({ queryKey: ["bankStatementPreview"] });
    } finally {
      setBusy(false);
    }
  }

  return (
    <ImportScreen icon={PARSER} title={outcome() ? "Import complete" : "Import bank statements"} subtitle={props.source?.account ?? undefined}
      busy={busy()} back={props.back} onDrop={select}>
      <Show when={outcome()} fallback={
        <form onSubmit={event => { event.preventDefault(); void submit(); }}>
          <FileChooser chosen={chosenFile()} disabled={busy()} onSelect={select} label="Statements to import" accept={STATEMENT_EXTENSIONS.join(",")} multiple
            prompt="Drop one account’s statements here" button="Choose files"
            hint="CSVs from any bank Timeline doesn’t already sync. Overlapping dates are fine. You’ll check them before anything is saved." />
          <Show when={shared()}>{files => (
            <button type="button" class="mt-4 rounded-full bg-primary px-5 py-3 font-medium text-primary-foreground"
              onClick={() => select(files())}>Preview statements</button>
          )}</Show>
          <Show when={chosen() && query.isError}>
            <p role="alert" class="mt-4 text-destructive">{query.error instanceof ApiError ? query.error.message : "Couldn’t read these files."}</p>
          </Show>
          <Show when={chosen() && query.isPending}><p role="status" class="mt-4 text-muted-foreground">Reading…</p></Show>
          <Show when={preview()}>{data => (
            <fieldset disabled={busy()} class="contents">
              <Show when={!props.source && accounts().length > 0}>
                <label class="mt-5 block font-medium">Account
                  <select class={`${fieldClass} mt-1 block w-full font-normal sm:w-80`} value={choice()} onChange={event => { setError(""); setChoice(event.currentTarget.value); }}>
                    <option value="" disabled selected={!choice()}>Choose an account</option>
                    <For each={accounts()}>{item => <option value={item.name} selected={choice() === item.name}>{item.account}</option>}</For>
                    <option value={NEW_ACCOUNT} selected={choice() === NEW_ACCOUNT}>New account</option>
                  </select>
                </label>
              </Show>
              <Show when={!props.source && naming()}>
                <label class="mt-5 block font-medium">Account name
                  <input class={`${fieldClass} mt-1 block w-full font-normal sm:w-80`} autocomplete="off" maxLength={60} placeholder="Such as Everyday account"
                    value={name()} onInput={event => { setError(""); setName(event.currentTarget.value); }} />
                </label>
                <p class="mt-1 text-muted-foreground">
                  {source() ? "Adds to the account you already have." : "Shown on each transaction. You can rename it later."}
                </p>
              </Show>
              <Show when={data().files.unusable.length > 0}><LeftOut files={data().files.unusable} /></Show>
              <Show when={data().columnsChanged && !data().columnsMatch && layout() === null}>
                <p class="mt-4 text-muted-foreground">These columns are different from this account’s last ones, so check them again.</p>
              </Show>
              <Questions preview={data()} disabled={query.isPlaceholderData} choose={choose} />
              <Show when={data().missing.length > 0}>
                <p role="alert" class="mt-5 font-medium">Choose which column holds the {data().missing.join(" and the ")}.</p>
              </Show>
              <Show when={!undecided()}><Reading preview={data()} account={account()} firstImport={source() === undefined} /></Show>
              <div class="mt-4 flex items-baseline gap-3">
                <p class="min-w-0 flex-1 text-muted-foreground"><Show when={!undecided()}>{otherColumns()}</Show></p>
                <Show when={data().missing.length === 0}>
                  <button type="button" class={`${linkClass} shrink-0`} aria-expanded={columnsOpen()} onClick={() => setEditing(!editing())}>
                    {columnsOpen() ? "Hide columns" : "Change columns"}
                  </button>
                </Show>
              </div>
              <Show when={columnsOpen()}><Columns preview={data()} layout={latestLayout(data())} choose={choose} /></Show>
              <Show when={!undecided()}>
                <Show when={action()} fallback={<p class="mt-5 font-medium">There’s nothing new to import.</p>}>{label => (
                  <button type="submit" class={`${primaryClass} mt-5`} disabled={busy() || query.isPlaceholderData || !account()}>
                    {busy() ? "Importing…" : label()}
                  </button>
                )}</Show>
                <Show when={action() && !account()}><span class="ml-3 text-muted-foreground">{naming() ? "Name the account first." : "Choose an account first."}</span></Show>
              </Show>
            </fieldset>
          )}</Show>
          <Show when={error()}><p role="alert" class="mt-4 text-destructive">{error()}</p></Show>
        </form>
      }>{done => (
        <>
          <p role="status" class="flex items-center gap-2 rounded-lg bg-card p-4">
            <IconCheck class="size-5 shrink-0 text-primary" />
            <span class="min-w-0">
              {[done().added > 0 && `${count(done().added, "transaction")} added to ${done().account}`, done().corrected > 0 && `${count(done().corrected, "transaction")} updated`]
                .filter(Boolean).join(", ") || "Everything was already imported"}.
            </span>
          </p>
          <Show when={done().pending > 0}>
            <p class="mt-3 text-muted-foreground">{count(done().pending, "pending transaction")} left out. Import a later statement to add {done().pending === 1 ? "it" : "them"}.</p>
          </Show>
          <Show when={done().leftOut.length > 0}>
            <p class="mt-3 text-muted-foreground wrap-anywhere">Left out because {done().leftOut.length === 1 ? "it" : "they"} couldn’t be used: {done().leftOut.join(", ")}.</p>
          </Show>
          <div class="mt-4 flex flex-wrap items-center gap-4">
            <button type="button" class={primaryClass} onClick={reset}>Import another</button>
            <Show when={done().latest}>{latest => <a class={linkClass} href={buildTimelineUrl(latest())}>View {onDay(longDay, latest().date)}</a>}</Show>
          </div>
        </>
      )}</Show>
    </ImportScreen>
  );
}
