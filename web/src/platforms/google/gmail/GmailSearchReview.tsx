import { GMAIL_SEARCH_LIMIT, type GmailReview, type GmailReviewAction } from "@platforms/google/gmail/shared/search";
import { t3ChatUrl } from "@shared/t3-integration";
import { useLocation } from "@solidjs/router";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import SourceIcon from "../../../components/SourceIcon";
import { reviewGmailSearch } from "../../../lib/api";

const primary = "rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground enabled:hover:bg-primary/90 disabled:opacity-40";
const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });

function Request(props: { id: string }) {
  const [review, setReview] = createSignal<GmailReview>();
  const [waiting, setWaiting] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [selected, setSelected] = createSignal<string[]>([]);
  const [status, setStatus] = createSignal("Opening request…");
  const controller = new AbortController();
  let timer: number | undefined;

  function finish(message: string) {
    controller.abort();
    window.clearTimeout(timer);
    setSelected([]);
    setReview(undefined);
    setWaiting(false);
    setStatus(message);
  }

  async function act(action: GmailReviewAction) {
    if (busy()) return;
    const sending = action === "share" && !!review()?.target;
    if (sending) window.clearTimeout(timer);
    setBusy(true);
    try {
      const result = await reviewGmailSearch(review()?.id ?? props.id, action, controller.signal, action === "share" ? selected() : undefined);
      if (controller.signal.aborted) return;
      if ("done" in result) {
        if (action === "decline") finish(waiting() ? "Excerpts withdrawn." : "Request closed. Nothing shared.");
        else finish("Sent to T3 Code. The agent will continue in the selected chat.");
        return;
      }
      if ("waiting" in result) {
        setSelected([]);
        setReview(undefined);
        setWaiting(true);
        setStatus("Ready to collect. Return to the original chat and say “done” before the request expires.");
      } else setReview(result);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => finish("This request expired. Ask the chat to start again."), result.expires - Date.now());
    } catch (error) {
      if (controller.signal.aborted) return;
      if (sending && (error instanceof TypeError || error instanceof SyntaxError)) {
        finish("Delivery unconfirmed. Check the chat before trying again.");
      } else finish(error instanceof Error ? error.message : "Couldn’t finish this request.");
    } finally {
      setBusy(false);
    }
  }

  const clear = () => finish("Reopen the link to review this request.");
  onMount(() => {
    window.addEventListener("pagehide", clear);
    void act("review");
  });
  onCleanup(() => {
    window.removeEventListener("pagehide", clear);
    controller.abort();
    window.clearTimeout(timer);
  });

  return (
    <Show when={review()} fallback={
      <>
        <p role="status" class="mt-5 text-muted-foreground">{status()}</p>
        <Show when={waiting()}>
          <button type="button" class="mt-4 text-sm text-primary" disabled={busy()} onClick={() => act("decline")}>Withdraw excerpts</button>
        </Show>
      </>
    }>
      {(request) => (
        <>
          <div class="mb-6 mt-2 flex flex-wrap items-baseline justify-between gap-2 text-sm text-muted-foreground">
            <span class="wrap-anywhere">{request().account}</span>
            <span>Expires at {new Date(request().expires).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</span>
          </div>
          <Show when={request().target}>{target => (
            <div class="mb-5 border-b border-border pb-4 wrap-anywhere">
              <div class="text-xs text-muted-foreground">Send to T3 Code / <bdi>{target().project.title}</bdi></div>
              <a class="font-medium text-primary hover:underline" rel="external"
                href={t3ChatUrl(target().environmentId, target().chat.id)}>
                <bdi>{target().chat.title}</bdi> ↗
              </a>
              <span class="ml-2 font-mono text-xs text-muted-foreground" title={target().chat.id}>
                …{target().chat.id.slice(-8)}
              </span>
            </div>
          )}</Show>
          <h1 class="font-display text-2xl font-medium">{request().results ? "Choose what to share" : "Allow one Gmail search?"}</h1>
          <Show when={!request().target}>
            <p class="mt-2 text-sm text-muted-foreground">Requested via <strong class="font-medium text-foreground wrap-anywhere">{request().connection}</strong></p>
          </Show>
          <blockquote class="my-4 text-lg wrap-anywhere">“<bdi>{request().purpose}</bdi>”</blockquote>
          <div class="rounded-lg bg-secondary px-4 py-3">
            <div class="mb-1 text-xs font-medium text-muted-foreground">Gmail query</div>
            <code class="block whitespace-pre-wrap text-sm wrap-anywhere" dir="ltr">{request().query}</code>
          </div>
          <p class="mt-4 text-sm text-muted-foreground">{request().target
            ? "Check the destination above. Timeline can confirm the chat exists, but can’t tell who created this link."
            : "Timeline can’t verify the chat. Only approve a request you started."}</p>
          <Show when={request().results} fallback={
            <p class="mt-3 text-sm leading-relaxed">Timeline will send this query to Gmail and show you up to {GMAIL_SEARCH_LIMIT} matches. You choose what to share next.</p>
          }>
            {(results) => (
              <>
                <Show when={results().items.length} fallback={
                  <p class="mt-5">{results().more ? "No emails to share from this page." : "No matching emails available to share."}</p>
                }>
                  <p class="mt-3 text-sm leading-relaxed">{request().target
                    ? "Selected excerpts and the details shown with them will stay in the chat. Sending starts an AI turn and may use credits."
                    : "Only checked excerpts and the details shown with them will go to the agent. They may stay in the chat."}</p>
                  <div class="mt-3 divide-y divide-border border-y border-border">
                    <For each={results().items}>{item => (
                      <label class="flex cursor-pointer items-start gap-3 py-4">
                        <input type="checkbox" class="mt-1 size-4 shrink-0 accent-primary"
                          disabled={busy()} checked={selected().includes(item.id)}
                          onChange={e => setSelected(e.currentTarget.checked ? [...selected(), item.id] : selected().filter(id => id !== item.id))} />
                        <span class="min-w-0 text-sm wrap-anywhere">
                          <span class="flex items-baseline justify-between gap-2">
                            <bdi class="font-medium">{item.subject || "(No subject)"}</bdi>
                            <time class="shrink-0 text-xs text-muted-foreground" datetime={item.date}>{date.format(new Date(item.date))}</time>
                          </span>
                          <span class="mt-1 block text-xs text-muted-foreground"><bdi>{item.from}</bdi></span>
                          <span class="mt-2 block whitespace-pre-wrap text-muted-foreground" dir="auto">{item.excerpt}</span>
                        </span>
                      </label>
                    )}</For>
                  </div>
                </Show>
                <Show when={results().more}><p class="mt-3 text-sm text-muted-foreground">Only the first {GMAIL_SEARCH_LIMIT} matches were checked. Ask the chat for a narrower search to see others.</p></Show>
              </>
            )}
          </Show>

          <div class="sticky bottom-0 flex items-center justify-end gap-3 bg-background py-4">
            <button type="button" class="rounded-lg px-4 py-2.5 text-sm hover:bg-accent" disabled={busy()} onClick={() => act("decline")}>Decline</button>
            <Show when={request().results} fallback={
              <button type="button" class={primary} disabled={busy()} onClick={() => act("search")}>{busy() ? "Please wait…" : "Allow once"}</button>
            }>
              {(results) => (
                <Show when={results().items.length}>
                  <button type="button" class={primary} disabled={busy() || !selected().length} onClick={() => act("share")}>
                    {request().target ? "Send & continue" : selected().length ? `Share ${selected().length} ${selected().length === 1 ? "excerpt" : "excerpts"}` : "Share excerpts"}
                  </button>
                </Show>
              )}
            </Show>
          </div>
        </>
      )}
    </Show>
  );
}

export default function GmailSearchReview() {
  const location = useLocation();
  return (
    <div class="h-full overflow-auto">
      <div class="mx-auto max-w-xl px-5 pt-8 sm:pt-14">
        <div class="flex items-center gap-2 font-medium"><SourceIcon source="gmail" class="size-5 text-red-400" /> Gmail</div>
        <Show when={location.hash.slice(1)} keyed fallback={<p>Open the review link from your chat.</p>}>
          {id => <Request id={id} />}
        </Show>
      </div>
    </div>
  );
}
