import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { KEYTERM_ERROR, splitTerms, validKeyterms, type VocabularyChange, type VocabularyList } from "@shared/keyterms";
import ContactSelector from "../../components/ContactSelector";
import { useContacts } from "../../lib/queries";
import { ROUTES } from "../../lib/routes";
import { scribeVocabulary } from "../../lib/api";

const action = "text-xs font-medium text-primary hover:underline disabled:opacity-50";
const field = "block mt-1 w-full rounded-md border border-border bg-background px-3 py-2 focus-visible:outline-primary";

function SuggestFor(props: { id: number | null; onChange: (id: number | null) => void }) {
  const contacts = useContacts(() => ({ includeHidden: false }));
  const selected = () => contacts.data?.find(person => person.id === props.id);
  return (
    <div class="space-y-1">
      <p>Suggest for <span class="text-xs text-muted-foreground">(optional)</span></p>
      <Show when={props.id !== null} fallback={
        <ContactSelector selectedContactIds={[]} label="Suggest for" excludeIds={contacts.data?.filter(c => c.is_self).map(c => c.id)}
          onChange={ids => props.onChange(ids[0] ?? null)} />
      }>
        <div class="flex items-center gap-3">
          <span>{selected()?.display_name ?? (contacts.isPending ? "Loading…" : "Contact unavailable")}</span>
          <button type="button" class={action} onClick={() => props.onChange(null)}>Remove contact</button>
        </div>
      </Show>
      <Show when={contacts.isError}><p role="alert" class="text-xs text-destructive">Could not load contacts.</p></Show>
    </div>
  );
}

interface Picker {
  eventId: number;
  draft: string;
  onChange: (text: string) => void;
  onBack: () => void;
}

export default function VocabularyLists(props: { picker?: Picker }) {
  let back: HTMLButtonElement | undefined;
  onMount(() => {
    back?.focus();
    void load();
    if (!props.picker) return;
    const refresh = () => {
      if (!busy()) void load();
    };
    window.addEventListener("focus", refresh);
    onCleanup(() => window.removeEventListener("focus", refresh));
  });
  const [lists, setLists] = createSignal<VocabularyList[]>([]);
  const [contactId, setContactId] = createSignal<number | null>(null);
  const [editor, setEditor] = createSignal<VocabularyList | "new">();
  const [title, setTitle] = createSignal("");
  const [text, setText] = createSignal("");
  const [error, setError] = createSignal("");
  const [deleting, setDeleting] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  let controller: AbortController | undefined;
  onCleanup(() => controller?.abort());

  async function load(change?: VocabularyChange) {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    try {
      const result = await scribeVocabulary(props.picker?.eventId, signal, change);
      if (signal.aborted) return;
      setLists(result.lists);
      setEditor(undefined);
      return result.lists;
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : "Could not load vocabulary lists.");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  let nameField: HTMLInputElement | undefined;
  function edit(list?: VocabularyList) {
    setError("");
    setDeleting(false);
    setContactId(list?.contactId ?? null);
    setTitle(list?.title ?? "");
    setText(list ? list.terms.join("\n") : "");
    setEditor(list ?? "new");
    queueMicrotask(() => nameField?.focus());
  }

  function save(list: VocabularyList | "new") {
    const fields = { title: title().trim(), terms: splitTerms(text()), contactId: contactId() };
    return load(list === "new" ? { action: "create", ...fields } : { action: "update", id: list.id, revision: list.revision, ...fields });
  }

  async function add(list: VocabularyList, picker: Picker) {
    const latest = await load();
    if (!latest) return;
    if (!latest.some(item => item.id === list.id && item.revision === list.revision && item.suggested === list.suggested)) {
      setError("This list or its contact changed. Review the updated lists before adding terms.");
      return;
    }
    const terms = [...new Set([...splitTerms(picker.draft), ...list.terms])];
    if (!validKeyterms(terms)) {
      setError(KEYTERM_ERROR);
      return;
    }
    picker.onChange(terms.join("\n"));
    picker.onBack();
  }

  const terms = () => splitTerms(text());
  return (
    <div class="space-y-3 text-sm">
      <Show when={props.picker}>{picker =>
        <div class="flex flex-wrap justify-between gap-2">
          <button type="button" ref={back} class={action} onClick={() => picker().onBack()}>← Back to terms</button>
          <a class={action} href={`${ROUTES.RECORDINGS}?tab=vocabulary`} target="_blank" rel="noopener noreferrer">Manage lists ↗</a>
        </div>
      }</Show>
      <fieldset disabled={busy()} class="min-w-0 space-y-3 text-sm">
        <Show when={editor()} keyed fallback={
          <>
            <Show when={!props.picker}>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-sm text-muted-foreground">Save names and phrases to reuse when transcribing with Scribe.</span>
                <button type="button" class="rounded-md bg-primary px-3 py-1.5 text-primary-foreground" onClick={() => edit()}>+ New list</button>
              </div>
            </Show>
            <For each={lists()} fallback={<p class="text-muted-foreground">{busy() ? "Loading…" : props.picker ? "Use Manage lists to create your first list." : "Create a list for a recurring call or topic."}</p>}>
              {list => (
                <div class="rounded-md border border-border p-3 space-y-2">
                  <div class="flex items-start justify-between gap-2">
                    <span class="font-medium wrap-anywhere">{list.title}</span>
                    <Show when={props.picker} fallback={<button type="button" class={action} onClick={() => edit(list)}>Edit</button>}>
                      {picker => <button type="button" class={`${action} shrink-0`} onClick={() => add(list, picker())}>Add terms</button>}
                    </Show>
                  </div>
                  <Show when={(!props.picker || list.suggested) && list.contact}>
                    {contact => <p class="text-xs text-primary wrap-anywhere">Suggested for {contact().name}</p>}
                  </Show>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={list.terms}>{term => <span class="rounded-md bg-muted px-2 py-1 text-xs wrap-anywhere">{term}</span>}</For>
                  </div>
                </div>
              )}
            </For>
            <p class="text-xs text-muted-foreground">Only the terms you confirm go to Scribe. List names and contact links stay in Timeline.</p>
          </>
        }>
          {list => (
            <>
              <h3 class="font-medium">{list === "new" ? "New vocabulary list" : "Edit vocabulary list"}</h3>
              <label class="block">List name
                <input ref={nameField} class={field} maxLength={80} value={title()} onInput={e => setTitle(e.currentTarget.value)} placeholder="Weekly review" />
              </label>
              <label class="block">Terms, one per line
                <textarea class={field} rows={5} spellcheck={false} value={text()} onInput={e => setText(e.currentTarget.value)} />
              </label>
              <SuggestFor id={contactId()} onChange={setContactId} />
              <Show when={!validKeyterms(terms())}><p class="text-xs text-destructive">{KEYTERM_ERROR}</p></Show>
              <Show when={list !== "new" && deleting() && list} keyed>
                {saved => <div class="rounded-md border border-border p-3">
                  <p>Delete this list from Timeline?</p>
                  <div class="mt-2 flex gap-3">
                    <button type="button" class={action} onClick={() => setDeleting(false)}>Keep list</button>
                    <button type="button" class="text-xs text-destructive" onClick={() => load({ action: "delete", id: saved.id, revision: saved.revision })}>Delete list</button>
                  </div>
                </div>}
              </Show>
              <div class="gap-3 items-center" classList={{ flex: !deleting(), hidden: deleting() }}>
                {list !== "new" && <button type="button" class="text-xs text-destructive" onClick={() => setDeleting(true)}>Delete</button>}
                <button type="button" class="ml-auto text-xs" onClick={() => { setEditor(undefined); if (error()) void load(); }}>Cancel</button>
                <button type="button" class="rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50"
                  disabled={!title().trim() || !terms().length || !validKeyterms(terms())}
                  onClick={() => save(list)}>Save list</button>
              </div>
            </>
          )}
        </Show>
        <Show when={error()}><p role="alert" class="text-xs text-destructive">{error()}</p></Show>
      </fieldset>
    </div>
  );
}
