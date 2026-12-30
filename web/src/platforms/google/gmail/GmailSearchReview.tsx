import { ROUTES } from "../../../lib/routes";
import { IconCheck } from "../../../ui/icons";
import { rowAction } from "../../../components/ConversationSubscription";
import { GMAIL_SEARCH_LIMIT, type GmailOption, type GmailBody, type GmailReview, type GmailReviewAction } from "@platforms/google/gmail/shared/search";
import { t3ChatUrl } from "@shared/t3-integration";
import { useLocation } from "@solidjs/router";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import SourceIcon from "../../../components/SourceIcon";
import { ApiError, reviewGmailSearch } from "../../../lib/api";

const primary = "rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground enabled:hover:bg-primary/90 disabled:opacity-40";
const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });

/** No reply, or one that does not say what happened: what was asked for may have been done. */
function isUnconfirmed(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof ApiError && !error.explained);
}

function FollowChoice(props: { item: GmailOption; request: string }) {
  const [state, setState] = createSignal<"ready" | "busy" | "following" | "failed">("ready");
  const [error, setError] = createSignal("");
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  async function follow() {
    setState("busy");
    try {
      await reviewGmailSearch(props.request, "follow", controller.signal, [props.item.id]);
      setState("following");
    } catch (e) {
      setState("failed");
      setError(isUnconfirmed(e) ? "Check Settings → T3 Code → Following to see if this conversation is followed." :
        e instanceof Error ? e.message : "Couldn’t follow this conversation.");
    }
  }
  return (
    <li class="py-4 text-sm">
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0 wrap-anywhere">
          <bdi class="font-medium">{props.item.subject || "(No subject)"}</bdi>
          <bdi class="mt-1 block text-xs text-muted-foreground">{props.item.from}</bdi>
        </div>
        <Show when={state() !== "failed"}>
          <Show when={state() === "following"} fallback={
            <button type="button" class={rowAction} disabled={state() === "busy"} onClick={follow}>
              {state() === "busy" ? "Starting…" : "Follow"}
            </button>
          }>
            <span role="status" class="flex shrink-0 items-center gap-1.5 font-medium"><IconCheck class="size-4 text-primary" />Following</span>
          </Show>
        </Show>
      </div>
      <Show when={error()}><p class="mt-2 text-destructive" role="alert">{error()}</p></Show>
    </li>
  );
}

function Request(props: { id: string }) {
  const [review, setReview] = createSignal<GmailReview>();
  const [sent, setSent] = createSignal<{ request: Pick<GmailReview, "id" | "target">; choices: GmailOption[] }>();
  const [waiting, setWaiting] = createSignal(false);
  const [actionInProgress, setActionInProgress] = createSignal<GmailReviewAction>();
  const busy = () => !!actionInProgress();
  const [selected, setSelected] = createSignal<string[]>([]);
  const [preview, setPreview] = createSignal<GmailReview["results"]>();
  const [tooLarge, setTooLarge] = createSignal(false);
  const [short, setShort] = createSignal<string[]>([]);
  let heading: HTMLHeadingElement | undefined;
  const [status, setStatus] = createSignal("Opening request…");
  const controller = new AbortController();
  let timer: number | undefined;

  function finish(message: string) {
    controller.abort();
    window.clearTimeout(timer);
    setSent(undefined);
    setSelected([]);
    setPreview(undefined);
    setReview(undefined);
    setWaiting(false);
    setStatus(message);
  }

  function showPreview(results?: GmailReview["results"]) {
    setTooLarge(false);
    setPreview(results);
    heading?.scrollIntoView({ block: "end" });
    heading?.focus({ preventScroll: true });
  }

  function chosenBody(item: { id: string; body?: GmailBody | null }) {
    return short().includes(item.id) ? null : item.body;
  }

  function share() {
    const ids = preview()?.items.map(item => chosenBody(item)?.id ?? item.id);
    return act("share", ids);
  }

  function scheduleExpiry(request: Pick<GmailReview, "expires"> | undefined) {
    if (!request) throw new Error("Request unavailable. Ask the chat to start again.");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => finish("This request expired. Ask the chat to start again."), request.expires - Date.now());
  }

  function showSent(choices?: GmailOption[]) {
    const request = review();
    finish("Sent to T3 Code. The agent will continue in the selected chat.");
    if (request?.target && choices?.length) {
      setSent({ request: { id: request.id, target: request.target }, choices });
      timer = window.setTimeout(() => finish("Sent to T3 Code. The time to choose conversations has expired. Check Settings → T3 Code → Following for active follows."), request.expires - Date.now());
    }
  }

  async function act(action: GmailReviewAction, ids?: string[]) {
    if (busy()) return;
    const sending = ["share", "sendOnce"].includes(action) && !!review()?.target;
    if (sending) window.clearTimeout(timer);
    setActionInProgress(action);
    try {
      const result = await reviewGmailSearch(review()?.id ?? props.id, action, controller.signal, ids);
      if (controller.signal.aborted) return;
      if ("tooLarge" in result) {
        scheduleExpiry(review());
        setTooLarge(true);
        return;
      }
      if ("done" in result) {
        if (action === "decline") finish(waiting() ? "Selection withdrawn." : "Request closed. Nothing shared.");
        else showSent(result.choices);
        return;
      }
      if ("waiting" in result) {
        setSelected([]);
        setPreview(undefined);
        setReview(undefined);
        setWaiting(true);
        setStatus("Ready to collect. Return to the original chat and say “done” before the request expires.");
      } else if (action === "preview") {
        showPreview(result.results);
      } else setReview(result);
      scheduleExpiry(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (sending && isUnconfirmed(error)) {
        finish("Delivery unconfirmed. Check the chat before trying again.");
      } else finish(error instanceof Error ? error.message : "Couldn’t finish this request.");
    } finally {
      setActionInProgress(undefined);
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
        <Show when={sent()} fallback={<p role="status" class="mt-5 text-muted-foreground">{status()}</p>}>{data => (
          <section class="pb-8">
            <div class="mb-6 flex items-center gap-2 border-b border-border pb-4 font-medium">
              <SourceIcon source="gmail" class="size-5 text-red-400" /> Gmail
              <span role="status" class="ml-auto flex items-center gap-1.5 text-sm"><IconCheck class="size-4 text-primary" />Sent to T3 Code</span>
            </div>
            <Show when={data().request.target}>{target => (
              <div class="mb-6 wrap-anywhere">
                <div class="text-xs text-muted-foreground">T3 Code / <bdi>{target().project.title}</bdi></div>
                <a class="font-medium text-primary hover:underline" rel="external" href={t3ChatUrl(target().environmentId, target().chat.id)}>
                  <bdi>{target().chat.title}</bdi> ↗
                </a>
              </div>
            )}</Show>
            <h1 class="font-display text-2xl font-medium">Keep this chat updated?</h1>
            <p class="mt-2 text-sm leading-relaxed">Follow a conversation to send new emails to this chat, including your replies since the search. Timeline checks about every five minutes.</p>
            <p class="mt-2 text-sm text-muted-foreground">Updates include the sender, subject, time and text. No attachments. Each update starts an AI turn and may use credits.</p>
            <ul class="my-5 divide-y divide-border border-y border-border">
              <For each={data().choices}>{item => <FollowChoice request={data().request.id} item={item} />}</For>
            </ul>
            <p class="text-sm text-muted-foreground">Only conversations you choose are followed. Stop anytime in <a class="text-primary hover:underline" href={ROUTES.T3_FOLLOWING}>Settings → T3 Code → Following</a>.</p>
          </section>
        )}</Show>
        <Show when={waiting()}>
          <button type="button" class="mt-4 text-sm text-primary" disabled={busy()} onClick={() => act("decline")}>Withdraw selection</button>
        </Show>
      </>
    }>
      {(request) => (
        <>
          <div class="mb-5 flex items-center gap-2 border-b border-border pb-4 font-medium">
            <SourceIcon source="gmail" class="size-5 text-red-400" /> Gmail
            <span class="ml-auto text-xs font-normal text-muted-foreground">
              Expires at {new Date(request().expires).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
            </span>
          </div>
          <Show when={request().results}>
            <div class="mb-4 text-sm text-muted-foreground wrap-anywhere">{request().account}</div>
          </Show>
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
          <h1 ref={heading} tabindex="-1" class="font-display text-2xl font-medium outline-none">
            {preview() ? "Review before sending" : request().results ? "Choose emails" : "Search and share once?"}
          </h1>
          <Show when={!request().target}>
            <p class="mt-2 text-sm text-muted-foreground">Requested via <strong class="font-medium text-foreground wrap-anywhere">{request().connection}</strong></p>
          </Show>
          <Show when={!preview()}>
            <blockquote class="my-4 text-lg wrap-anywhere">“<bdi>{request().purpose}</bdi>”</blockquote>
            <Show when={request().results} fallback={
              <div class="rounded-lg bg-muted p-4 text-sm">
                <div class="mb-1 text-xs text-muted-foreground wrap-anywhere">Gmail query · {request().account}</div>
                <code class="block whitespace-pre-wrap wrap-anywhere" dir="ltr">{request().query}</code>
              </div>
            }>
              <details class="mb-3 text-sm">
                <summary class="cursor-pointer text-muted-foreground">Gmail query</summary>
                <code class="mt-2 block whitespace-pre-wrap wrap-anywhere" dir="ltr">{request().query}</code>
              </details>
            </Show>
          </Show>
          <Show when={request().results} fallback={
            <>
              <p class="my-3 text-sm leading-relaxed">
                Timeline will {request().target ? "send" : "share"} the sender, date, subject and cleaned text of{" "}
                <strong>up to {GMAIL_SEARCH_LIMIT} matching emails</strong>{" "}
                {request().target ? "directly to this chat" : "with the requesting MCP session"}. No attachments.
              </p>
              <p class="text-sm text-muted-foreground">
                Matches can include unrelated mail, quoted replies and hidden text. The chat and model provider may retain them.
                {request().target && " Continuing uses an AI turn and may cost credits."}
              </p>
            </>
          }>
            {(results) => (
              <>
                <Show when={results().items.length} fallback={
                  <p class="mt-5">{results().more ? "No emails to share from this page." : "No matching emails available to share."}</p>
                }>
                  <p class="mt-3 text-sm leading-relaxed text-muted-foreground">{preview()
                    ? "The chat may retain the text and details below, including quoted replies or text hidden in the original email." +
                      (request().target ? " Sending starts an AI turn and may use credits." : "")
                    : "Timeline will load text only for the emails you choose. You’ll review it before sending. Attachments are excluded."}</p>
                  <div class="mt-3 divide-y divide-border">
                    <For each={(preview() ?? results()).items}>{item => (
                      <div class="py-4">
                        <label class="flex items-start gap-3" classList={{ "cursor-pointer": !preview() }}>
                          <Show when={!preview()}>
                            <input type="checkbox" class="mt-1 size-4 shrink-0 accent-primary"
                              disabled={busy()} checked={selected().includes(item.id)}
                              onChange={e => setSelected(e.currentTarget.checked ? [...selected(), item.id] : selected().filter(id => id !== item.id))} />
                          </Show>
                          <span class="min-w-0 flex-1 text-sm wrap-anywhere">
                            <span class="flex items-baseline justify-between gap-2">
                              <bdi class="font-medium">{item.subject || "(No subject)"}</bdi>
                              <time class="shrink-0 text-xs text-muted-foreground" datetime={item.date}>{date.format(new Date(item.date))}</time>
                            </span>
                            <span class="mt-1 block text-xs text-muted-foreground"><bdi>{item.from}</bdi></span>
                            <span class="mt-2 block whitespace-pre-wrap" classList={{ "text-muted-foreground": !preview() }} dir="auto">
                              {chosenBody(item)?.text ?? item.excerpt}
                            </span>
                          </span>
                        </label>
                        <Show when={preview()}>
                          <Show when={item.body} fallback={<p class="mt-2 text-xs text-muted-foreground">Email text unavailable. Only the excerpt will be sent.</p>}>
                            {body => (
                              <>
                                <Show when={chosenBody(item)?.truncated}>
                                  <p class="mt-2 text-xs text-muted-foreground">This is part of the email. Only the text above will be sent.</p>
                                </Show>
                                <button type="button" class="mt-2 text-sm text-primary hover:underline" disabled={busy()}
                                  onClick={() => {
                                    setTooLarge(false);
                                    setShort(ids => ids.includes(item.id) ? ids.filter(id => id !== item.id) : [...ids, item.id]);
                                  }}>
                                  {short().includes(item.id) ? body().truncated ? "Use longer text" : "Use full text" : "Use excerpt"}
                                </button>
                              </>
                            )}
                          </Show>
                        </Show>
                      </div>
                    )}</For>
                  </div>
                </Show>
                <Show when={!preview() && results().more}><p class="mt-3 text-sm text-muted-foreground">Only the first {GMAIL_SEARCH_LIMIT} matches were checked. Ask the chat for a narrower search to see others.</p></Show>
              </>
            )}
          </Show>

          <Show when={!preview()}>
            <p class="my-3 text-sm text-muted-foreground">
              Only approve a request you started. {request().target ? "Timeline can’t verify who created this link. Check the query and chat above." : "Timeline can’t verify the chat."}
            </p>
          </Show>
          <Show when={tooLarge()}>
            <p role="alert" class="mb-2 text-sm text-destructive">Too much text for one reply. Use excerpts or go back and choose fewer emails.</p>
          </Show>
          <Show when={!request().results}>
            <button type="button" class={primary + " mt-2 w-full"} disabled={busy()} onClick={() => act("sendOnce")}>
              {actionInProgress() === "sendOnce" ? "Searching and sharing…" : request().target ? "Search & send once" : "Search & share once"}
            </button>
          </Show>
          <div class="flex items-center justify-end gap-2 bg-background py-4" classList={{ "sticky bottom-0": !!request().results && !preview(), "border-t border-border": !!request().results }}>
            <button type="button" class="mr-auto rounded-lg py-2.5 text-sm hover:underline" disabled={busy()} onClick={() => act("decline")}>Decline</button>
            <Show when={request().results} fallback={
              <button type="button" class="text-sm font-medium text-primary hover:underline" disabled={busy()} onClick={() => act("search")}>
                {actionInProgress() === "search" ? "Searching…" : "Review results first"}
              </button>
            }>
              {(results) => (
                <Show when={results().items.length}>
                  <Show when={preview()} fallback={
                    <button type="button" class={primary} disabled={busy() || !selected().length} onClick={() => act("preview", selected())}>
                      {busy() ? "Loading…" : "Review text"}
                    </button>
                  }>
                    <button type="button" class="px-2 py-2.5 text-sm hover:underline" disabled={busy()} onClick={() => showPreview()}>Back</button>
                    <button type="button" class={primary} disabled={busy()} onClick={share}>
                      {request().target ? "Send & continue" : "Share"}
                    </button>
                  </Show>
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
        <Show when={location.hash.slice(1)} keyed fallback={<p>Open the review link from your chat.</p>}>
          {id => <Request id={id} />}
        </Show>
      </div>
    </div>
  );
}
