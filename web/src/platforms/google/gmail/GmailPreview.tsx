import { GMAIL_DAYS, type GmailPreview as Preview, type GmailThread } from "@platforms/google/gmail/shared/preview";
import { A } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import SourceIcon from "../../../components/SourceIcon";
import { fetchGmailPreview } from "../../../lib/api";
import Dialog from "../../../ui/Dialog";

const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function messageTime(iso: string, showDate = true) {
  const clock = iso.slice(11, 16);
  return showDate ? `${shortDate.format(new Date(iso))} ${clock}` : clock;
}

function name(mailbox: string) {
  return mailbox.replace(/ <[^<>]+>$/, "");
}

function ThreadRow(props: {
  thread: GmailThread;
  date?: string;
  open: boolean;
  onOpenChange: (id: string | undefined) => void;
}) {
  const messages = createMemo(() => props.thread.messages.filter(m => !props.date || m.time.startsWith(props.date)));
  const last = () => messages()[messages().length - 1];
  const party = () => last().sent ? "To " + (last().to.map(name).join(", ") || "recipients") : name(last().from);
  const subject = () => props.thread.subject || "(No subject)";
  return (
    <>
      <button type="button" class="flex w-full items-start gap-3 rounded-lg p-3 text-left hover:bg-accent focus-visible:bg-accent" onClick={() => props.onOpenChange(props.thread.id)}>
        <time datetime={last().time} class="shrink-0 pt-0.5 text-xs tabular-nums text-muted-foreground" classList={{ "min-w-22": !props.date }}>
          {messageTime(last().time, !props.date)}
        </time>
        <div class="min-w-0 flex-1">
          <div class="flex items-baseline gap-2">
            <span class="truncate font-medium">{party()}</span>
            <Show when={messages().length > 1}><span class="text-xs text-muted-foreground">{messages().length}</span></Show>
          </div>
          <p class="truncate">{subject()} <span class="text-muted-foreground">{last().excerpt && " — "}{last().excerpt}</span></p>
        </div>
      </button>
      <Dialog open={props.open} onClose={() => props.onOpenChange(undefined)} title={<span class="wrap-anywhere">{subject()}</span>}
        class="max-w-xl" description={`Gmail excerpts · Last ${GMAIL_DAYS} days · UTC`}>
        <div class="divide-y divide-border text-sm">
          <For each={props.thread.messages}>{message => (
            <div class="py-3 wrap-anywhere">
              <div class="flex items-baseline justify-between gap-3">
                <strong>{message.sent ? "You" : message.from}</strong>
                <time datetime={message.time} class="shrink-0 text-xs tabular-nums text-muted-foreground">{messageTime(message.time)}</time>
              </div>
              <Show when={message.to.length}><p class="text-xs text-muted-foreground">To {message.to.join(", ")}</p></Show>
              <Show when={message.subject && message.subject !== props.thread.subject}>
                <p class="mt-2 font-medium">{message.subject}</p>
              </Show>
              <p class="mt-2">{message.excerpt}</p>
            </div>
          )}</For>
        </div>
        <a class="mt-2 inline-block text-sm text-primary hover:underline" href={`https://mail.google.com/mail/#all/${props.thread.id}`}
          target="_blank" rel="noreferrer">Open in Gmail ↗</a>
      </Dialog>
    </>
  );
}

// Keep excerpts out of the persisted query cache, including when a day is revisited.
export default function GmailPreview(props: {
  date?: string;
  refresh?: string | number | null;
  hidden?: boolean;
  onCount?: (count: number) => void;
}) {
  const [state, setState] = createStore<{ preview?: Preview }>({});
  // Keep only the open thread id while hidden. Reopen it if it is still visible after refreshing.
  const [openId, setOpenId] = createSignal<string>();
  const [revision, reload] = createSignal(0);
  const refresh = () => reload(v => v + 1);
  const visibilityChanged = () => {
    setState("preview", undefined);
    refresh();
  };
  const focus = () => {
    if (!document.hidden && state.preview) refresh();
  };
  window.addEventListener("focus", focus);
  document.addEventListener("visibilitychange", visibilityChanged);
  onCleanup(() => {
    window.removeEventListener("focus", focus);
    document.removeEventListener("visibilitychange", visibilityChanged);
  });
  const [failed, setFailed] = createSignal(false);
  const [search, setSearch] = createSignal("");
  createEffect(() => {
    revision();
    if (document.hidden) return;
    const controller = new AbortController();
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    const timer = setTimeout(visibilityChanged, Math.max(0, midnight.getTime() - Date.now()));
    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
    void props.refresh;
    setFailed(false);
    fetchGmailPreview(props.date, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result.threads.some(thread => thread.id === openId())) setOpenId(undefined);
      setState("preview", reconcile(result));
      props.onCount?.(result.threads.length);
    }, () => {
      if (controller.signal.aborted) return;
      setFailed(true);
      setState("preview", undefined);
      props.onCount?.(0);
    });
  });
  onCleanup(() => props.onCount?.(0));
  const threads = createMemo(() => {
    const term = search().trim().toLowerCase();
    return (state.preview?.threads ?? []).filter(t => !term || t.subject.toLowerCase().includes(term) ||
      t.messages.some(m => [m.subject, m.from, ...m.to, m.excerpt].some(s => s.toLowerCase().includes(term))));
  });
  return (
    <Show when={!props.hidden && (!props.date || threads().length || failed())}>
      <section class="mb-5 rounded-lg bg-card text-sm" aria-label="Gmail preview">
        <div class="flex items-center gap-2 px-3 pt-3 pb-1">
          <SourceIcon source="gmail" class="text-red-400" />
          <h2 class="font-medium">Gmail</h2>
          <span class="text-xs text-muted-foreground">UTC</span>
          <Show when={props.date} fallback={<span class="text-xs text-muted-foreground">Last {GMAIL_DAYS} days</span>}>
            <A class="ml-auto text-xs text-primary hover:underline" href="/sync/gmail">Search recent mail →</A>
          </Show>
        </div>
        <Show when={!props.date}>
          <div class="p-3">
            <input type="search" class="w-full rounded-md border border-border bg-background px-3 py-2" aria-label="Search recent Gmail"
              placeholder="Search subjects, people and excerpts" value={search()} onInput={e => setSearch(e.currentTarget.value)} />
          </div>
        </Show>
        <div class="divide-y divide-border">
          <For each={threads()} fallback={<p role="status" class="p-3 text-muted-foreground">
            {failed() ? "Couldn’t load Gmail preview." : !state.preview ? "Loading…" : search() ? "No matching threads." :
              state.preview?.syncedAt ? "No recent conversations." : "Sync Gmail to see recent conversations."}
          </p>}>
            {thread => <ThreadRow thread={thread} date={props.date} open={thread.id === openId()} onOpenChange={setOpenId} />}
          </For>
        </div>
      </section>
    </Show>
  );
}
