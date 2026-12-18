import { useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import { recordingContacts, recordingPerson } from "@shared/recording-contacts";
import ContactSelector from "../../components/ContactSelector";
import { editRecordingContacts } from "../../lib/api";
import { getResolvedNameOr } from "../../lib/identities";
import { invalidateTimelineEventQueries, invalidateTranscriptEstimates, queryKeys } from "../../lib/queries";
import { buildContactsUrl } from "../../lib/routes";
import type { TimelineEvent } from "../../lib/types";

export default function RecordingContacts(props: { event: Pick<TimelineEvent, "id" | "source" | "people">; contacts?: { id: number; name: string }[] }) {
  const client = useQueryClient();
  const ids = createMemo(() => recordingContacts(props.event.people));
  const multiple = () => props.event.source === "pixel-recorder";
  const matched = () => multiple() || ids().length ? [] : props.contacts ?? [];
  const retained = () => multiple() ? ids() : [];
  const label = (id: number) => props.contacts?.find(person => person.id === id)?.name ?? getResolvedNameOr(recordingPerson(id), "Linked contact");
  const [editing, setEditing] = createSignal(false);
  const [name, setName] = createSignal<string>();
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal("");
  const action = "text-xs text-muted-foreground hover:text-primary hover:underline";
  function close() {
    setEditing(false);
    setName(undefined);
    setError("");
  }
  async function save(contacts: number[], newName?: string) {
    if (pending()) return;
    const eventId = props.event.id;
    setPending(true);
    try {
      await editRecordingContacts(eventId, { previous: ids(), contacts, newName });
      invalidateTimelineEventQueries(client);
      if (multiple()) client.invalidateQueries({ queryKey: queryKeys.recordingTranscript(eventId) });
      else invalidateTranscriptEstimates(client, eventId);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update contacts");
    } finally {
      setPending(false);
    }
  }
  return (
    <fieldset disabled={pending()} class="min-w-0 mb-1">
      <div class="flex items-center gap-x-2 gap-y-1 flex-wrap">
        <For each={matched()}>{contact => (
          <a class={matched().length === 1 ? "text-xs text-primary hover:underline" : "text-sm font-medium truncate hover:underline"}
            href={buildContactsUrl({ id: contact.id })}>
            {matched().length === 1 ? "View contact" : contact.name}
          </a>
        )}</For>
        <For each={ids()}>{id => (
          <span class="inline-flex min-w-0 max-w-full items-center gap-1">
            <a class="text-sm font-medium truncate hover:underline" href={buildContactsUrl({ id })}>
              {label(id)}
            </a>
            <button type="button" class={action} aria-label={`Unlink ${label(id)}`}
              onClick={() => save(ids().filter(other => other !== id))}>Unlink</button>
          </span>
        )}</For>
        <Show when={!editing()}>
          <button type="button" class={action} onClick={() => setEditing(true)}>
            {!ids().length && !matched().length ? "Link to contact" : multiple() ? "Add participant" : "Change"}
          </button>
        </Show>
      </div>
      <Show when={editing()}>
        <div class="mt-1 space-y-1">
          <Show when={!multiple()}><p class="text-xs text-muted-foreground">Applies to this recording only.</p></Show>
          <div class="flex gap-3">
            <button type="button" class={action} onClick={() => setName(name() === undefined ? "" : undefined)}>
              {name() === undefined ? "New contact" : "Existing contact"}
            </button>
            <button type="button" class={action} onClick={close}>Cancel</button>
          </div>
          <Show when={name() !== undefined} fallback={
            <ContactSelector autofocus selectedContactIds={[]} excludeIds={matched().length === 1 ? matched().map(person => person.id) : ids()}
              onChange={contacts => save([...retained(), ...contacts])} />
          }>
            <form class="flex flex-wrap gap-2" onSubmit={e => {
              e.preventDefault();
              const value = name()?.trim();
              if (value) void save(retained(), value);
            }}>
              <input class="min-w-0 flex-1 border rounded-md p-1 text-sm" aria-label="Contact name" placeholder="Name"
                value={name()} onInput={e => setName(e.currentTarget.value)} />
              <button type="submit" class={action} disabled={!name()?.trim()}>Create and link</button>
            </form>
          </Show>
        </div>
      </Show>
      <Show when={error()}><p role="alert" class="text-xs text-destructive">{error()}</p></Show>
    </fieldset>
  );
}
