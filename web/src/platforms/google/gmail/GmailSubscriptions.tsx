import type { GmailSubscription } from "@platforms/google/gmail/shared/search";
import { createSignal, For, onMount, Show } from "solid-js";
import { deliveryTime, rowAction } from "../../../components/ConversationSubscription";
import { gmailSubscriptions } from "../../../lib/api";
import { IconCheck, IconWarning } from "../../../ui/icons";

export default function GmailSubscriptions() {
  const [rows, setRows] = createSignal<GmailSubscription[]>([]);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  async function load(stop?: string) {
    setBusy(true);
    setError("");
    try {
      setRows(await gmailSubscriptions(stop));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t load followed conversations.");
    } finally {
      setBusy(false);
    }
  }
  onMount(() => void load());
  return (
    <Show when={rows().length || error()}>
      <section class="mb-6 rounded-lg border border-border bg-card px-4 pt-4 text-sm" aria-label="Followed Gmail conversations">
        <h3 class="font-medium">Following in T3 Code</h3>
        <Show when={error()}><p role="alert" class="py-3 text-destructive">{error()}</p></Show>
        <ul class="divide-y divide-border">
          <For each={rows()}>{row => (
            <li class="py-4">
              <div class="flex items-center justify-between gap-3">
                <div class="min-w-0 wrap-anywhere">
                  <bdi class="font-medium">{row.subject || "(No subject)"}</bdi>
                  <div class="mt-1 text-muted-foreground"><bdi>{row.target.project.title}</bdi> / <bdi>{row.target.chat.title}</bdi></div>
                </div>
                <button type="button" class={rowAction} disabled={busy()} onClick={() => load(row.id)}>Stop</button>
              </div>
              <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span class="flex items-center gap-1.5 font-medium">
                  <Show when={row.problem} fallback={<><IconCheck class="size-4 text-primary" />Following</>}>
                    <IconWarning class="size-4 text-amber-500" />Needs attention
                  </Show>
                </span>
                <span class="text-muted-foreground">Last delivery · {row.lastAccepted ? deliveryTime(row.lastAccepted) : "None yet"}</span>
              </div>
              <Show when={row.problem}><p role="alert" class="mt-2">{row.problem}</p></Show>
            </li>
          )}</For>
        </ul>
      </section>
    </Show>
  );
}
