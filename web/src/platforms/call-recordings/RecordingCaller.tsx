import { recordingContacts, recordingPerson } from "@shared/recording-contacts";
import { createEffect, createMemo, For, on, Show } from "solid-js";
import { extractIdentifiers, getResolvedIdentity, getResolvedNameOr, resolveIdentifiers } from "../../lib/identities";
import { buildContactsUrl } from "../../lib/routes";
import type { TimelineEvent } from "../../lib/types";

export default function RecordingCaller(props: {
  event: TimelineEvent;
  context: "standalone" | "timeline" | "conversation";
  onPersonClick?: (identifier: string, source: string, e: MouseEvent) => void;
}) {
  const people = createMemo(() => extractIdentifiers([props.event]));
  const linked = createMemo(() => recordingContacts(props.event.people));
  // A conversation's participant list doesn't include corrections made to a recording.
  createEffect(on(linked, ids => { void resolveIdentifiers(ids.map(recordingPerson)); }));
  const contacts = createMemo(() => {
    if (linked().length) {
      return linked().map(id => ({ id, name: getResolvedNameOr(recordingPerson(id), "Linked contact") }));
    }
    if (props.context === "conversation") return [];
    const matched = new Map<number, string>();
    for (const person of people()) {
      const identity = getResolvedIdentity(person);
      if (identity?.contactId && identity.name && !identity.isSelf) matched.set(identity.contactId, identity.name);
    }
    return Array.from(matched, ([id, name]) => ({ id, name }));
  });
  // A recording placed by its call may include the owner, so use the title when there are multiple people.
  const peer = () => people().length === 1 ? people()[0] : null;
  const name = () => getResolvedNameOr(peer(), props.event.title ?? "Unknown caller");

  return (
    <div class="flex flex-wrap gap-x-2 text-sm font-medium empty:hidden">
      <For each={contacts()} fallback={
        <Show when={props.context === "standalone"}>
          <Show when={props.onPersonClick && peer()} fallback={<p class="truncate">{name()}</p>}>
            {identifier => (
              <button type="button" class="truncate text-left hover:text-primary hover:underline"
                onClick={e => props.onPersonClick?.(identifier(), props.event.source, e)}>
                {name()}
              </button>
            )}
          </Show>
        </Show>
      }>
        {contact => <a class="truncate hover:underline" href={buildContactsUrl({ id: contact.id })}>{contact.name}</a>}
      </For>
    </div>
  );
}
