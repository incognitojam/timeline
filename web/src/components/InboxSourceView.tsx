import { A, useNavigate, useParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import { createStore, reconcile, type SetStoreFunction } from "solid-js/store";
import {
  type InboxParserInfo,
  type InboxSourceFields,
  InboxSourceSaveError,
  type InboxSourceInfo,
  type InboxSourcesResponse,
} from "../lib/api";
import { useInboxAccounts, useInboxSources, useSaveInboxSource } from "../lib/queries";
import { safeDecode } from "../lib/routes";
import Dialog from "../ui/Dialog";
import { IconChevronLeft } from "../ui/icons";
import SegmentedControl from "../ui/SegmentedControl";
import { ConfigurationRow, SettingRowLabel, StagedToggle, secondaryButtonClass } from "./SyncSourceConfigurationForm";

/** The form's values; patterns are edited as one comma-separated line. */
interface Draft {
  name: string;
  enabled: boolean;
  parser: string;
  account: string;
  type: "local" | "rclone";
  remote: string;
  local: string;
  patterns: string;
}

type Confirmation = { count: number; archivePath: string; deletesFromRemote: boolean };

/** The route segment that opens an empty form; the API refuses it as a source name. */
const NEW_SOURCE = "new";
/** Every source shares the inbox source colour, as the list does. */
const ROW_SOURCE = "inbox";

const inputClass =
  "w-full rounded-sm border border-border bg-background px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50 sm:w-80";

function draftFrom(source: InboxSourceInfo | null, parsers: InboxParserInfo[]): Draft {
  if (source) {
    return {
      name: source.name,
      enabled: source.enabled,
      parser: source.parser,
      account: source.account ?? "",
      type: source.type,
      remote: source.remote ?? "",
      local: source.local,
      patterns: (source.patterns ?? []).join(", "),
    };
  }
  const parser = parsers[0];
  return {
    name: "",
    enabled: true,
    parser: parser?.name ?? "",
    account: "",
    type: "local",
    remote: "",
    local: "",
    patterns: (parser?.defaultPatterns ?? []).join(", "),
  };
}

/** `stored` keeps the source's patterns and folder as they are when unedited: a pattern may hold a comma, a folder from config.toml a space. */
function fieldsFrom(
  draft: Draft,
  parser: InboxParserInfo | undefined,
  stored: { text: string; patterns: string[]; local: string } | null,
): InboxSourceFields {
  const patterns = stored && draft.patterns === stored.text
    ? stored.patterns
    : draft.patterns.split(",").map((pattern) => pattern.trim()).filter(Boolean);
  return {
    type: draft.type,
    // An unchanged folder goes back exactly as stored, even one copied from config.toml.
    local: stored && draft.local === stored.local ? stored.local : draft.local.trim(),
    ...(draft.type === "rclone" ? { remote: draft.remote.trim() } : {}),
    parser: draft.parser,
    ...(parser?.account === "unused" ? {} : { account: draft.account.trim() }),
    patterns,
    enabled: draft.enabled,
  };
}

function accountDescription(parser: InboxParserInfo | undefined): string {
  if (!parser) return "";
  if (parser.account === "detected") return "Optional: read from each export when left blank.";
  if (parser.name === "whatsapp-backup") {
    return "Your own number as + and digits, like +447700900000. Your messages land under your phone: identity.";
  }
  if (parser.name === "bank") return "What you call the account, such as Everyday account. Changing it renames the account on every transaction, old and new.";
  return "The label its events are stored under, such as your username. Required.";
}

function confirmationText(confirmation: Confirmation): string {
  if (confirmation.count === 0) return `Each file this source imports will be moved to ${confirmation.archivePath}.`;
  const files = `${confirmation.count} ${confirmation.count === 1 ? "file" : "files"}`;
  return `${files} already in this folder will be imported and moved to ${confirmation.archivePath}.`;
}

function SourceFields(props: {
  draft: Draft;
  setDraft: SetStoreFunction<Draft>;
  changed: (key: keyof Draft) => boolean;
  fieldError: (field: keyof Draft) => string | null;
  isNew: boolean;
  name: string;
  parsers: InboxParserInfo[];
  parser: InboxParserInfo | undefined;
  accountLocked: boolean;
  accounts: string[];
  editable: boolean;
  basePath: string;
  /** Where a source copied from config.toml keeps its folder, while that is still something other than a folder name. */
  carriedFolder: string | null;
  onParserChange: (parser: string) => void;
}) {
  const [advanced, setAdvanced] = createSignal(false);
  // A refused pattern opens the section; correcting it must not close the section on the way.
  createEffect(() => {
    if (props.fieldError("patterns") !== null) setAdvanced(true);
  });
  return (
    <>
    <ConfigurationRow changed={false} source={ROW_SOURCE}>
      <SettingRowLabel
        label="Name"
        for="inbox-name"
        description={props.isNew
          ? "Lowercase letters, digits and hyphens. It can't change later: import history and upload tokens use it."
          : "Fixed: import history and upload tokens use it."}
        showRequired={false}
        error={props.fieldError("name")}
      />
      <div class="sm:justify-self-end">
        <Show when={props.isNew} fallback={<span class="font-mono text-sm">{props.name}</span>}>
          <input
            id="inbox-name"
            class={`${inputClass} font-mono`}
            placeholder="whatsapp"
            value={props.draft.name}
            onInput={(event) => props.setDraft("name", event.currentTarget.value)}
          />
        </Show>
      </div>
    </ConfigurationRow>

    <ConfigurationRow changed={props.changed("enabled")} source={ROW_SOURCE}>
      <SettingRowLabel label="Enabled" description="Off stops watching the folder and refuses uploads." showRequired={false} error={null} />
      <div class="sm:justify-self-end">
        <StagedToggle label="Enabled" checked={props.draft.enabled} disabled={!props.editable} onChange={(checked) => props.setDraft("enabled", checked)} />
      </div>
    </ConfigurationRow>

    <ConfigurationRow changed={props.changed("parser")} source={ROW_SOURCE}>
      <SettingRowLabel label="Parser" for="inbox-parser" description="What the files are." showRequired={false} error={props.fieldError("parser")} />
      <div class="sm:justify-self-end">
        <select
          id="inbox-parser"
          class={inputClass}
          value={props.draft.parser}
          onChange={(event) => props.onParserChange(event.currentTarget.value)}
        >
          <For each={props.parsers}>
            {(option) => <option value={option.name} selected={option.name === props.draft.parser}>{option.label}</option>}
          </For>
        </select>
      </div>
    </ConfigurationRow>

    <Show when={props.parser?.account !== "unused"}>
      <ConfigurationRow changed={props.changed("account")} source={ROW_SOURCE}>
        <SettingRowLabel
          label={props.parser?.name === "bank" ? "Account name" : "Account"}
          for="inbox-account"
          description={props.accountLocked
            ? "Locked: this source has imported files, and later ones must land under the same account. Add a new source for another account."
            : accountDescription(props.parser)}
          showRequired={false}
          error={props.fieldError("account")}
        />
        <div class="sm:justify-self-end">
          <input
            id="inbox-account"
            class={`${inputClass} font-mono`}
            list="inbox-account-suggestions"
            readOnly={props.accountLocked}
            value={props.draft.account}
            onInput={(event) => props.setDraft("account", event.currentTarget.value)}
          />
          <datalist id="inbox-account-suggestions">
            <For each={props.accounts}>{(account) => <option value={account} />}</For>
          </datalist>
        </div>
      </ConfigurationRow>
    </Show>

    <ConfigurationRow changed={props.changed("type")} source={ROW_SOURCE}>
      <SettingRowLabel
        label="Files arrive"
        description="By hand, by upload or by Taildrop into the folder, or pulled from an rclone remote."
        showRequired={false}
        error={props.fieldError("type")}
      />
      <div class="sm:justify-self-end">
        <SegmentedControl
          label="Files arrive"
          options={[{ value: "local", label: "In the folder" }, { value: "rclone", label: "From rclone" }] as const}
          value={props.draft.type}
          disabled={!props.editable}
          onChange={(type) => props.setDraft("type", type)}
        />
      </div>
    </ConfigurationRow>

    <Show when={props.draft.type === "rclone"}>
      <ConfigurationRow changed={props.changed("remote")} source={ROW_SOURCE}>
        <SettingRowLabel
          label="Remote"
          for="inbox-remote"
          description="The rclone remote and path, like gdrive:SMS Backup. The inbox-rclone sync pulls from it."
          showRequired={false}
          error={props.fieldError("remote")}
        />
        <div class="sm:justify-self-end">
          <input
            id="inbox-remote"
            class={`${inputClass} font-mono`}
            placeholder="gdrive:SMS Backup"
            value={props.draft.remote}
            onInput={(event) => props.setDraft("remote", event.currentTarget.value)}
          />
        </div>
      </ConfigurationRow>
    </Show>

    <ConfigurationRow changed={props.changed("local")} source={ROW_SOURCE}>
      <SettingRowLabel
        label="Folder"
        for="inbox-folder"
        description={
          <Show
            when={props.carriedFolder}
            fallback={<>A folder name; the folder is in <span class="font-mono">{props.basePath}</span>.</>}
          >
            {(folder) => (
              <>
                Kept from <span class="font-mono">config.toml</span>: <span class="font-mono">{folder()}</span>. To move it, enter a
                folder name; the folder is in <span class="font-mono">{props.basePath}</span>.
              </>
            )}
          </Show>
        }
        showRequired={false}
        error={props.fieldError("local")}
      />
      <div class="sm:justify-self-end">
        <input
          id="inbox-folder"
          class={`${inputClass} font-mono`}
          placeholder="whatsapp"
          value={props.draft.local}
          onInput={(event) => props.setDraft("local", event.currentTarget.value)}
        />
      </div>
    </ConfigurationRow>

    <details class="group" open={advanced()} onToggle={(event) => setAdvanced(event.currentTarget.open)}>
      <summary class="cursor-pointer px-4 py-3 text-sm text-muted-foreground hover:text-foreground">Advanced</summary>
      <ConfigurationRow changed={props.changed("patterns")} source={ROW_SOURCE}>
        <SettingRowLabel
          label="File patterns"
          for="inbox-patterns"
          description="Comma-separated names to import, such as *.zip. Blank reads every file."
          showRequired={false}
          error={props.fieldError("patterns")}
        />
        <div class="sm:justify-self-end">
          <input
            id="inbox-patterns"
            class={`${inputClass} font-mono`}
            value={props.draft.patterns}
            onInput={(event) => props.setDraft("patterns", event.currentTarget.value)}
          />
        </div>
      </ConfigurationRow>
    </details>
    </>
  );
}

export default function InboxSourceView() {
  const params = useParams();
  const navigate = useNavigate();
  const routeName = () => safeDecode(params.name ?? "");
  const isNew = () => routeName() === NEW_SOURCE;

  const inboxQuery = useInboxSources();
  const save = useSaveInboxSource();
  const inbox = (): InboxSourcesResponse | null => inboxQuery.data ?? null;
  const parsers = () => inbox()?.parsers ?? [];
  const source = () => (isNew() ? null : inbox()?.sources.find((candidate) => candidate.name === routeName()) ?? null);
  const editable = () => inbox()?.imported === true;

  const [draft, setDraft] = createStore<Draft>(draftFrom(null, []));
  const [seeded, setSeeded] = createSignal<Draft | null>(null);
  /** `refused` is the field's value at the time, since the message no longer applies once it changes. */
  const [error, setError] = createSignal<{ message: string; field: string | null; refused?: Draft[keyof Draft] } | null>(null);
  const [applied, setApplied] = createSignal(false);
  const [confirmation, setConfirmation] = createSignal<Confirmation | null>(null);

  const parser = () => parsers().find((candidate) => candidate.name === draft.parser);
  const accountsQuery = useInboxAccounts(() => (parser()?.account === "unused" ? "" : draft.parser));
  const dirty = createMemo(() => {
    const base = seeded();
    return base !== null && (Object.keys(base) as (keyof Draft)[]).some((key) => base[key] !== draft[key]);
  });

  // The version the draft was made from: a save sends it, so a change saved
  // in another tab since is refused rather than overwritten.
  const [seededVersion, setSeededVersion] = createSignal<string | null>(null);

  function reseed() {
    const next = draftFrom(source(), parsers());
    setDraft(reconcile(next));
    setSeeded(next);
    setSeededVersion(source()?.updatedAt ?? null);
    setError(null);
  }

  const ready = () => inbox() !== null && (isNew() || source() !== null);
  // Seed when the page opens another source, whatever was typed, and when the
  // source changes underneath an unedited form.
  createEffect(on(routeName, () => {
    setSeeded(null);
    if (ready()) reseed();
  }));
  createEffect(on([() => source()?.updatedAt, () => parsers().length], () => {
    if (ready() && !dirty()) reseed();
  }, { defer: true }));

  function changeParser(name: string) {
    const previous = parser();
    const next = parsers().find((candidate) => candidate.name === name);
    // Patterns that were the old parser's defaults follow the new parser's.
    if (draft.patterns === (previous?.defaultPatterns ?? []).join(", ")) {
      setDraft("patterns", (next?.defaultPatterns ?? []).join(", "));
    }
    setDraft("parser", name);
  }

  async function submit(confirmFiles?: number) {
    setError(null);
    setApplied(false);
    const version = seededVersion();
    try {
      const saved = await save.mutateAsync({
        name: isNew() ? draft.name.trim() : routeName(),
        fields: fieldsFrom(draft, parser(), storedFields()),
        ...(version ? { expectedUpdatedAt: version } : {}),
        ...(confirmFiles === undefined ? {} : { confirmFiles }),
      });
      setConfirmation(null);
      setSeeded(null);
      setApplied(true);
      if (isNew()) navigate(`/sync/inbox/${encodeURIComponent(saved.name)}`, { replace: true });
    } catch (caught) {
      if (caught instanceof InboxSourceSaveError && caught.confirmFiles) {
        setConfirmation(caught.confirmFiles);
        return;
      }
      setConfirmation(null);
      setError({
        message: caught instanceof Error ? caught.message : String(caught),
        field: caught instanceof InboxSourceSaveError ? caught.field : null,
        refused: caught instanceof InboxSourceSaveError ? draft[caught.field as keyof Draft] : undefined,
      });
    }
  }

  // Sources copied from config.toml may keep a path for a folder; anything saved here is a folder name.
  const carriedFolder = () => {
    const current = source();
    const isName = (local: string) => !/[\\/~]/.test(local) && !local.startsWith(".");
    return current && !isName(current.local) && draft.local === current.local ? current.folder : null;
  };
  const storedFields = () => {
    const current = source();
    return current ? { text: (current.patterns ?? []).join(", "), patterns: current.patterns ?? [], local: current.local } : null;
  };
  const fieldError = (field: keyof Draft) => {
    const current = error();
    return current?.field === field && current.refused === draft[field] ? current.message : null;
  };
  // A refusal is shown beside its field when that field is on screen, and in the save bar otherwise.
  const shownFields = () => [
    ...(isNew() ? ["name"] : []),
    "parser",
    ...(parser()?.account === "unused" ? [] : ["account"]),
    "type",
    ...(draft.type === "rclone" ? ["remote"] : []),
    "local",
    "patterns",
  ];
  const formError = () => {
    const current = error();
    if (!current || shownFields().includes(current.field ?? "")) return null;
    const changed = current.field !== null && current.field in draft && current.refused !== draft[current.field as keyof Draft];
    return changed ? null : current.message;
  };
  const title = () => (isNew() ? "Add inbox source" : source()?.parser === "bank" ? source()?.account ?? routeName() : routeName());

  return (
    <div class="h-full overflow-auto">
      <div class="max-w-4xl mx-auto px-4 py-6">
        <div class="flex items-start gap-3 mb-6">
          <A href="/sync" class="p-2 hover:bg-accent rounded-md transition-colors" title="Back to sync">
            <IconChevronLeft class="w-5 h-5" />
          </A>
          <div class="flex-1 min-w-0">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
              <h1 class="font-display text-2xl font-medium truncate">{title()}</h1>
              <Show when={source()}>
                {(current) => (
                  <span class={`text-xs ${current().enabled ? "text-green-400" : "text-muted-foreground"}`}>
                    {current().enabled ? "On" : "Off"}
                  </span>
                )}
              </Show>
              <Show when={source()?.enabled && !dirty() && !save.isPending}>
                <A href={`/sync?import=${encodeURIComponent(routeName())}`}
                  class="ml-auto rounded-lg bg-primary/10 px-3 py-2 text-sm font-medium text-primary hover:bg-primary/20">
                  Import
                </A>
              </Show>
            </div>
            <p class="mt-1 text-sm text-muted-foreground">
              Files dropped into the source's folder are imported with its parser
              <Show when={inbox()?.archivePath}>{(archive) => <>, then moved to <span class="font-mono">{archive()}</span></>}</Show>.
            </p>
          </div>
        </div>

        <Show when={inboxQuery.isError}>
          <div class="rounded-lg bg-card p-6 text-muted-foreground text-center">Failed to load inbox sources.</div>
        </Show>
        <Show when={inbox() && !isNew() && !source()}>
          <div class="rounded-lg bg-card p-6 text-muted-foreground text-center">
            There's no inbox source named <span class="font-mono">{routeName()}</span>.
          </div>
        </Show>

        <Show when={inbox() && (isNew() || source()) ? inbox() : null}>
          {(loaded) => (
            <>
              <Show when={!loaded().imported}>
                <div role="status" class="mb-4 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
                  This source is still read from <span class="font-mono">config.toml</span> and can't be edited until the
                  service has moved the sources into its database. Check the service log, then restart the service.
                </div>
              </Show>
              <Show when={loaded().reloadError}>
                {(reloadError) => (
                  <div role="alert" class="mb-4 rounded-lg border border-destructive/40 bg-card px-4 py-3 text-sm text-destructive">
                    The last change was saved but couldn't be applied: {reloadError()}
                  </div>
                )}
              </Show>

              <form
                aria-label="Inbox source"
                class="overflow-clip rounded-lg border border-border bg-card"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!save.isPending) void submit();
                }}
              >
                <div class="flex min-h-11 items-center gap-3 border-b border-border px-4 py-2.5">
                  <div class="text-xs font-medium uppercase tracking-wider text-muted-foreground">Configuration</div>
                  <span class="h-px flex-1 bg-border" />
                </div>

                <fieldset disabled={!editable() || save.isPending} class="divide-y divide-border">
                  <SourceFields
                    draft={draft}
                    setDraft={setDraft}
                    changed={(key) => dirty() && seeded()?.[key] !== draft[key]}
                    fieldError={fieldError}
                    isNew={isNew()}
                    name={routeName()}
                    parsers={parsers()}
                    parser={parser()}
                    accountLocked={source()?.accountLocked ?? false}
                    accounts={accountsQuery.data ?? []}
                    editable={editable()}
                    basePath={loaded().basePath}
                    carriedFolder={carriedFolder()}
                    onParserChange={changeParser}
                  />
                </fieldset>

                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
                  <span>Inbox <span class="font-mono">{loaded().basePath}</span></span>
                  <span>Archive <span class="font-mono">{loaded().archivePath ?? "off"}</span></span>
                  <span>Watcher {loaded().watchEnabled ? "on" : "off"}</span>
                  <span>Set in config.toml</span>
                </div>

                <div class="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-card/95 px-4 py-3 backdrop-blur-sm">
                  <div class="mr-auto flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                    <Show when={formError()}>{(message) => <div role="alert" class="text-xs text-destructive">{message()}</div>}</Show>
                    <Show when={applied() && !dirty()}>
                      <span role="status" class="text-xs text-green-400">Applied</span>
                    </Show>
                  </div>
                  <button
                    type="button"
                    class="rounded-sm px-3 py-1.5 text-sm text-muted-foreground transition-colors enabled:hover:bg-accent enabled:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    disabled={!dirty() || save.isPending}
                    onClick={reseed}
                  >
                    Discard changes
                  </button>
                  <button
                    type="submit"
                    class="rounded-sm bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground transition-colors enabled:hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    disabled={!editable() || save.isPending || (!isNew() && !dirty())}
                  >
                    <Show when={!save.isPending} fallback={<span class="animate-pulse">Saving...</span>}>
                      {isNew() ? "Add source" : "Save changes"}
                    </Show>
                  </button>
                </div>
              </form>

              <Dialog open={confirmation() !== null} onClose={() => setConfirmation(null)} title={confirmation()?.count === 0 ? "Delete imported files from the remote?" : "Import the files already there?"} class="max-w-md">
                <Show when={confirmation()}>
                  {(current) => (
                    <div class="space-y-3 text-sm">
                      <p>{confirmationText(current())}</p>
                      <Show when={current().deletesFromRemote}>
                        <p>Each imported file is also deleted from the rclone remote{current().count === 0 ? ", once it has been pulled and imported" : ""}.</p>
                      </Show>
                      <div class="flex justify-end gap-2 pt-2">
                        <button type="button" class={secondaryButtonClass} onClick={() => setConfirmation(null)}>Cancel</button>
                        <button
                          type="button"
                          class="rounded-sm bg-primary px-3 py-1 text-sm font-medium text-primary-foreground transition-colors enabled:hover:bg-primary/90 disabled:opacity-50"
                          disabled={save.isPending}
                          onClick={() => void submit(current().count)}
                        >
                          {current().count === 0 ? "Save" : `Import ${current().count} ${current().count === 1 ? "file" : "files"}`}
                        </button>
                      </div>
                    </div>
                  )}
                </Show>
              </Dialog>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
