import { sourceLabel } from "@shared/sources";
import { createSignal, For, Match, Show, Switch } from "solid-js";
import { useContactPhotos } from "../lib/queries";
import { IconChevronRight } from "../ui/icons";

interface Props {
  contactId: number;
  photoLoads: number;
}

export default function ContactPhotoHistory(props: Props) {
  const [open, setOpen] = createSignal(false);
  return (
    <details class="group -mt-3 mb-5" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary class="flex w-fit cursor-pointer items-center gap-1 rounded-sm py-1 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <IconChevronRight class="size-4 group-open:rotate-90" aria-hidden />
        Photo history
      </summary>
      <Show when={open()}>
        <Photos {...props} />
      </Show>
    </details>
  );
}

function Photos(props: Props) {
  // A first visit may save a new picture while the history is already open.
  const query = useContactPhotos(() => props.contactId, () => props.photoLoads);
  return (
    <div class="mt-2 text-sm text-muted-foreground" aria-live="polite">
      <Switch>
        <Match when={query.isPending}>Loading photos…</Match>
        <Match when={query.isError}>
          Could not load photo history.{" "}
          <button type="button" class="text-primary underline" onClick={() => query.refetch()}>Try again</button>
        </Match>
        <Match when={query.data}>
          {(data) => (
            <ul class="flex max-h-80 flex-wrap gap-x-6 gap-y-4 overflow-y-auto">
              <For each={data().photos} fallback={<li>No saved photos yet.</li>}>
                {(photo) => {
                  const [failed, setFailed] = createSignal(false);
                  return (
                    <li class="text-xs">
                      <Show when={!failed()} fallback={<span class="grid size-24 place-items-center rounded-lg bg-muted">Unavailable</span>}>
                        <img
                          class="size-24 rounded-lg bg-muted object-contain"
                          src={`/api/contacts/${props.contactId}/photos/${photo.id}`}
                          alt={`${sourceLabel(photo.platform)} profile photo`}
                          loading="lazy"
                          onError={() => setFailed(true)}
                        />
                      </Show>
                      <div class="mt-2 font-medium text-foreground">{sourceLabel(photo.platform)}</div>
                      First seen <time class="whitespace-nowrap" datetime={photo.observedAt}>{new Date(photo.observedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}</time>
                    </li>
                  );
                }}
              </For>
            </ul>
          )}
        </Match>
      </Switch>
    </div>
  );
}
