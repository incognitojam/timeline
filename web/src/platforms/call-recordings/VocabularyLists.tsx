import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { KEYTERM_ERROR, splitTerms, validKeyterms, type VocabularyChange, type VocabularyContact, type VocabularyList } from "@shared/keyterms";
import { scribeVocabulary } from "../../lib/api";

const action = "text-xs font-medium text-primary hover:underline disabled:opacity-50";
const field = "block mt-1 w-full rounded-md border border-border bg-background px-3 py-2 focus-visible:outline-primary";

export default function VocabularyLists(props: { eventId: number; draft: string; onChange: (text: string) => void; onBack: () => void }) {
  let back: HTMLButtonElement | undefined;
  onMount(() => {
    back?.focus();
    void load();
  });
  const [lists, setLists] = createSignal<VocabularyList[]>([]);
  const [contacts, setContacts] = createSignal<VocabularyContact[]>([]);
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
      const result = await scribeVocabulary(props.eventId, signal, change);
      if (signal.aborted) return;
      setLists(result.lists);
      setContacts(result.contacts);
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
    setText(list ? list.terms.join("\n") : props.draft);
    setEditor(list ?? "new");
    queueMicrotask(() => nameField?.focus());
  }

  function save(list: VocabularyList | "new") {
    const fields = { title: title().trim(), terms: splitTerms(text()), contactId: contactId() };
    return load(list === "new" ? { action: "create", ...fields } : { action: "update", id: list.id, revision: list.revision, ...fields });
  }

  async function add(list: VocabularyList) {
    const latest = await load();
    if (!latest) return;
    if (!latest.some(item => item.id === list.id && item.revision === list.revision && item.suggested === list.suggested)) {
      setError("This list or its contact changed. Review the updated lists before adding terms.");
      return;
    }
    const terms = [...new Set([...splitTerms(props.draft), ...list.terms])];
    if (!validKeyterms(terms)) {
      setError(KEYTERM_ERROR);
      return;
    }
    props.onChange(terms.join("\n"));
    props.onBack();
  }

  const terms = () => splitTerms(text());
  return (
    <div class="space-y-3 text-sm">
      <button type="button" ref={back} class={action} onClick={props.onBack}>← Back to terms</button>
      <fieldset disabled={busy()} class="min-w-0 space-y-3 text-sm">
        <Show when={editor()} keyed fallback={
          <>
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs text-muted-foreground">Saved in Timeline</span>
              <button type="button" class={action} onClick={() => edit()}>+ New list</button>
            </div>
            <For each={lists()} fallback={<p class="text-muted-foreground">{busy() ? "Loading…" : "Create a list for a recurring call or topic."}</p>}>
              {list => (
                <div class="rounded-md border border-border p-3 space-y-2">
                  <Show when={list.suggested && list.contact}>
                    {contact => <p class="text-xs text-primary wrap-anywhere">Suggested for {contact().name}</p>}
                  </Show>
                  <div class="flex items-start justify-between gap-2">
                    <span class="font-medium wrap-anywhere">{list.title}</span>
                    <button type="button" class={action} onClick={() => edit(list)}>Edit</button>
                  </div>
                  <p class="text-xs text-muted-foreground wrap-anywhere">{list.terms.join(" · ")}</p>
                  <button type="button" class={action} onClick={() => add(list)}>Add terms</button>
                </div>
              )}
            </For>
            <p class="text-xs text-muted-foreground">Review the terms before sending. List names stay in Timeline.</p>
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
              <Show when={contacts().length || list !== "new" && list.contact}>
                <label class="block">Suggest for
                  <select class={field} onChange={e => setContactId(Number(e.currentTarget.value) || null)}>
                    <option value="" selected={contactId() === null}>No one</option>
                    {list !== "new" && !list.suggested && list.contact && <option value={list.contact.id} selected={contactId() === list.contact.id}>{list.contact.name}</option>}
                    <For each={contacts()}>{contact => <option value={contact.id} selected={contact.id === contactId()}>{contact.name}</option>}</For>
                  </select>
                </label>
              </Show>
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
