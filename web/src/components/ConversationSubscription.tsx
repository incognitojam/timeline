import type { ConversationSubscription, FollowSource, T3Target, T3Choice } from "@shared/t3-integration";
import { createQuery } from "@tanstack/solid-query";
import { createMemo, createSignal, createUniqueId, For, type JSX, Match, onCleanup, onMount, Show, Suspense, Switch } from "solid-js";
import { ROUTES } from "../lib/routes";
import { followDestinations, followIcon, conversationSubscription } from "../lib/api";
import Dialog from "../ui/Dialog";
import { IconCheck, IconWarning } from "../ui/icons";
import { DayProjectIcon as ProjectIcon } from "../platforms/t3code/T3ProjectIcon";

const shared = "server, channel and thread names, usernames, linked contact names (including which is you), times and text";
const secondary = "text-sm rounded-md border border-border px-3 py-1.5 hover:bg-accent disabled:opacity-50";
// Sized to sit in a row of the Info column; a full touch target on a phone.
export const rowAction = "shrink-0 rounded-md border border-border px-2.5 py-0.5 text-sm hover:bg-accent disabled:opacity-50 max-md:min-h-11 max-md:px-4";

function optionTitle(item: T3Choice) {
  return item.title.normalize().replace(/\s+/g, " ").trim();
}

function Destination(props: {
  source: FollowSource;
  conversationId: string;
  projectId?: string;
  onChoose: (item?: T3Choice) => void;
}) {
  const [options, setOptions] = createSignal<T3Choice[]>();
  const [error, setError] = createSignal("");
  const label = props.projectId ? "Chat" : "Project";
  const duplicates = createMemo(() => {
    const titles = new Set<string>();
    const repeated = new Set<string>();
    for (const item of options() ?? []) {
      const title = optionTitle(item);
      if (titles.has(title)) repeated.add(title);
      titles.add(title);
    }
    return repeated;
  });
  onMount(() => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    void followDestinations(props.source, props.conversationId, props.projectId, controller.signal).then(setOptions, e => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Couldn’t load T3 Code.");
    });
  });
  return (
    <Show when={!error()} fallback={<p role="alert">{error()} <a class="underline" href={ROUTES.T3_INTEGRATION}>Check connection</a></p>}>
      <label class="block space-y-1.5">
        <span class="font-medium">{label}</span>
        <select class="block w-full min-w-0 truncate rounded-md border border-border bg-background px-3 py-2 disabled:opacity-60"
          disabled={!options()?.length} required
          onChange={e => props.onChoose(options()?.find(item => item.id === e.currentTarget.value))}>
          <option value="">{!options() ? "Loading…" : !options()?.length ? `No available ${label.toLowerCase()}s` : `Choose a ${label.toLowerCase()}`}</option>
          <For each={options()}>{item =>
            <option value={item.id}>{item.title}{duplicates().has(optionTitle(item)) ? " · " + item.id.slice(-8) : ""}</option>
          }</For>
        </select>
      </label>
    </Show>
  );
}

function ChooseChat(props: {
  source: FollowSource;
  conversationId: string;
  busy: boolean;
  cancel: () => void;
  approve: (target: T3Target) => void;
}) {
  const [project, setProject] = createSignal<T3Choice>();
  const [chat, setChat] = createSignal<T3Choice>();
  return (
    <form class="space-y-4" onSubmit={event => {
      event.preventDefault();
      const selected = project();
      const thread = chat();
      if (selected && thread) props.approve({ project: selected, chat: thread });
    }}>
      <p>{props.source === "discord" ? "Send new posts to an existing T3 chat after Discord syncs."
        : "Send new messages to an existing T3 chat. Timeline can’t send texts back."} This gives the chat no additional access to Timeline.</p>
      <fieldset class="min-w-0 space-y-3" disabled={props.busy}>
        <Destination source={props.source} conversationId={props.conversationId} onChoose={value => { setChat(undefined); setProject(value); }} />
        <Show when={project()} keyed fallback={<label class="block space-y-1.5"><span class="font-medium">Chat</span>
          <select disabled class="block w-full rounded-md border border-border bg-background px-3 py-2 opacity-60"><option>Choose a project first</option></select></label>}>
          {selected => <Destination source={props.source} conversationId={props.conversationId} projectId={selected.id} onChoose={setChat} />}
        </Show>
      </fieldset>
      <p class="text-xs leading-relaxed text-muted-foreground">The chat and its AI provider receive {props.source === "discord"
        ? `${shared}. No history, files or other threads.`
        : "the conversation name, sender names, which messages are yours, times and text. No history, files, reactions or quoted replies."} Each batch can use AI credits.</p>
      <div class="flex justify-end gap-2">
        <button type="button" class={secondary} disabled={props.busy} onClick={props.cancel}>Cancel</button>
        <button class="rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50" disabled={!chat() || props.busy}>Start following</button>
      </div>
    </form>
  );
}

function FollowIcon(props: { source: FollowSource; conversationId: string; followId: string; title: string }) {
  const icon = createQuery(() => ({
    queryKey: ["followIcon", props.source, props.conversationId, props.followId] as const,
    queryFn: ({ queryKey: [, source, conversationId, followId], signal }) => followIcon(source, conversationId, followId, signal),
    retry: 1,
    refetchOnWindowFocus: true,
  }));
  return (
    <Suspense fallback={null}>
      <ProjectIcon project={props.title} icon={icon.data?.icon ?? undefined} />
    </Suspense>
  );
}

function Row(props: { label: string; children: JSX.Element }) {
  return (
    <div class="flex justify-between gap-3">
      <dt class="shrink-0 text-muted-foreground">{props.label}</dt>
      <dd class="min-w-0 break-words text-right font-medium">{props.children}</dd>
    </div>
  );
}

/** Kept to one line of the Info column: the time of day this year, the year before that. */
export function deliveryTime(time: string) {
  const date = new Date(time);
  return date.getFullYear() === new Date().getFullYear()
    ? date.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

export default function ConversationFollow(props: { source: FollowSource; conversationId: string; title: string }) {
  const heading = createUniqueId();
  const [open, setOpen] = createSignal(false);
  const [status, setStatus] = createSignal<ConversationSubscription>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let state: HTMLParagraphElement | undefined;

  // Ignore a pending background read once a newer request starts.
  let revision = 0;

  async function stop(id: string) {
    const conversation = props.conversationId;
    try {
      return await conversationSubscription(props.source, conversation, { stop: id });
    } catch (e) {
      // Another device may have replaced the follow. Read its status, never retry the DELETE.
      const result = await conversationSubscription(props.source, conversation);
      if (result.active) setError(e instanceof Error ? e.message : "Couldn’t stop following.");
      return result;
    }
  }

  async function request(change?: { target: T3Target } | { stop: string }) {
    if (busy()) return;
    ++revision;
    setBusy(true);
    setError("");
    const button = document.activeElement;
    try {
      const stopping = change && "stop" in change;
      const result = stopping ? await stop(change.stop) : await conversationSubscription(props.source, props.conversationId, change);
      const closing = open() && (change || result.active || result.unavailable);
      const focusState = closing || (stopping && (document.activeElement === button || document.activeElement === document.body));
      if (closing) setOpen(false);
      setStatus(result);
      // Allow the dialog to restore focus first. Don't pull focus back from elsewhere.
      if (focusState) setTimeout(() => {
        if (document.activeElement === document.body) state?.focus();
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t check this subscription.");
    } finally {
      setBusy(false);
    }
  }

  onMount(() => {
    void request();
    async function refresh() {
      if (document.hidden || open() || busy()) return;
      const read = ++revision;
      try {
        const result = await conversationSubscription(props.source, props.conversationId);
        if (read !== revision) return;
        setStatus(result);
        setError("");
      } catch (e) {
        if (read === revision) setError(e instanceof Error ? e.message : "Couldn’t check this subscription.");
      }
    }
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    onCleanup(() => {
      ++revision;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    });
  });
  const close = () => {
    setOpen(false);
    setError("");
  };
  const available = () => {
    const value = status();
    return value && !value.active ? value : undefined;
  };
  const current = () => {
    const value = status();
    return value?.active ? value : undefined;
  };

  return (
    <section id="conversation-follow" aria-labelledby={heading}>
      <h3 id={heading} class="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-2">T3 Code</h3>
      <div class="space-y-2 text-sm">
        <div class="flex items-center justify-between gap-3">
          <p ref={state} tabindex="-1" class="flex min-w-0 items-center gap-1.5 rounded-sm outline-offset-4">
            <Switch fallback={<span class="text-muted-foreground">{busy() ? "Checking…" : "Unavailable"}</span>}>
              <Match when={current()?.problem}>
                <IconWarning class="size-4 shrink-0 text-amber-500" aria-hidden="true" />
                <span class="font-medium">Needs attention</span>
              </Match>
              <Match when={current()}>
                <IconCheck class="size-4 shrink-0 text-primary" aria-hidden="true" />
                <span class="font-medium">Following</span>
              </Match>
              <Match when={available()}>{config =>
                <span class="text-muted-foreground">{config().unavailable ? "Unavailable" : "Not following"}</span>
              }</Match>
            </Switch>
          </p>
          <Switch>
            <Match when={current()}>{subscription =>
              <button class={rowAction} aria-label="Stop following" disabled={busy()}
                onClick={() => void request({ stop: subscription().id })}>Stop</button>
            }</Match>
            <Match when={available()}>{config =>
              <Show when={!config().unavailable}>
                <button class={rowAction} aria-label="Follow in T3 Code" onClick={() => {
                  setOpen(true);
                  void request();
                }}>Follow</button>
              </Show>
            }</Match>
            <Match when={!busy()}><button class={rowAction} onClick={() => void request()}>Retry</button></Match>
          </Switch>
        </div>
        <Show when={current()}>{subscription => (
          <>
            <Show when={subscription().problem}>{problem => <p role="alert" class="break-words">{problem()}</p>}</Show>
            <Show when={subscription().agent}><p>Started by an agent</p></Show>
            <dl class="space-y-2">
              <Show when={subscription().target} fallback={<Row label="Destination">Webhook</Row>}>{target => (
                <>
                  <Row label="Chat"><bdi title={target().chat.id.slice(-8)}>{target().chat.title}</bdi></Row>
                  <Row label="Project">
                    <span class="flex items-center justify-end gap-1.5">
                      <FollowIcon source={props.source} conversationId={props.conversationId} followId={subscription().id} title={target().project.title} />
                      <bdi class="min-w-0 wrap-anywhere" title={target().project.id.slice(-8)}>{target().project.title}</bdi>
                    </span>
                  </Row>
                </>
              )}</Show>
              <Show when={subscription().lastAccepted}>{time => (
                <Row label="Last delivery">
                  <time class="font-mono" datetime={time()} title={`Accepted by T3 · ${new Date(time()).toLocaleString()}`}>
                    {deliveryTime(time())}
                  </time>
                </Row>
              )}</Show>
            </dl>
          </>
        )}</Show>
        <Show when={available()?.unavailable}>{reason => <p class="text-xs text-muted-foreground">{reason()}</p>}</Show>
        <Show when={!open() && error()}>{message => <p role="alert" class="break-words text-destructive">{message()}</p>}</Show>
      </div>
      <Dialog open={open()} onClose={close} title="Follow in T3 Code"
        description={props.title} class="max-w-md">
        <div class="space-y-4 text-sm">
          <Show when={available()}>{config => (
            <Show when={config().direct} fallback={<p><a href={ROUTES.T3_INTEGRATION} class="text-primary underline">Connect T3 Code</a> to choose a chat.</p>}>
              <ChooseChat source={props.source} conversationId={props.conversationId} busy={busy()} cancel={close}
                approve={target => void request({ target })} />
            </Show>
          )}</Show>
          <Show when={error()}>{message => <p role="alert" class="text-destructive">{message()}</p>}</Show>
        </div>
      </Dialog>
    </section>
  );
}
