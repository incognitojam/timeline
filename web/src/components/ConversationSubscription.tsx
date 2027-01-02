import type { ConversationSubscription, FollowSource, T3Target, T3Choice } from "@shared/t3-integration";
import { useSearchParams } from "@solidjs/router";
import { createQuery } from "@tanstack/solid-query";
import { createMemo, createSignal, createUniqueId, Index, type JSX, onCleanup, onMount, Show, Suspense } from "solid-js";
import { ROUTES } from "../lib/routes";
import { followDestinations, followIcon, conversationSubscription } from "../lib/api";
import ProjectPicker from "./ProjectPicker";
import Dialog from "../ui/Dialog";
import { IconCheck, IconWarning } from "../ui/icons";
import { DayProjectIcon as ProjectIcon } from "../platforms/t3code/T3ProjectIcon";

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
  const [options, setOptions] = createSignal<Awaited<ReturnType<typeof followDestinations>>>();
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
      <ProjectPicker
        label={label}
        placeholder={!options() ? "Loading…" : !options()?.length ? `No available ${label.toLowerCase()}s` : `Choose a ${label.toLowerCase()}`}
        options={options() ?? []}
        optionLabel={item => duplicates().has(optionTitle(item)) ? `${item.title} · ${item.id.slice(-8)}` : item.title}
        icon={item => !props.projectId && <ProjectIcon project={item.title} icon={item.icon ?? undefined} />}
        onChoose={({ id, title }) => props.onChoose({ id, title })}
      />
    </Show>
  );
}

function ChooseChat(props: {
  discordDM: boolean;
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
      <p>{props.source === "discord" && !props.discordDM ? "Send new posts to an existing T3 chat after Discord syncs, including any from the past day that Timeline hasn’t collected yet."
        : "Send new messages to an existing T3 chat, including any from the past day that Timeline hasn’t collected yet. Timeline can’t send texts back."} This gives the chat no additional access to Timeline.</p>
      <fieldset class="min-w-0 space-y-3" disabled={props.busy}>
        <Destination source={props.source} conversationId={props.conversationId} onChoose={value => { setChat(undefined); setProject(value); }} />
        <Show when={project()} keyed fallback={
          <ProjectPicker label="Chat" options={[]} placeholder="Choose a project first" onChoose={setChat} />
        }>
          {selected => <Destination source={props.source} conversationId={props.conversationId} projectId={selected.id} onChoose={setChat} />}
        </Show>
      </fieldset>
      <p class="text-xs leading-relaxed text-muted-foreground">The chat and its AI provider receive {props.source === "discord"
        ? props.discordDM
          ? "the conversation name, Discord usernames, linked contact names, which messages are yours, times and text. No older history, calls, files or reactions."
          : "server, channel and thread names, usernames, linked contact names (including which is you), times and text. No older history, files or other threads."
        : "the conversation name, sender names, which messages are yours, times and text. No older history, files, reactions or quoted replies."} Each batch can use AI credits.</p>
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

export default function ConversationFollow(props: { discordDM: boolean; source: FollowSource; conversationId: string; title: string }) {
  const [search] = useSearchParams();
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
      if (result.rows.length) setError(e instanceof Error ? e.message : "Couldn’t stop following.");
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
      const closing = open() && (change || result.unavailable);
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
  const rows = () => status()?.rows ?? [];

  return (
    <section id="conversation-follow" aria-labelledby={heading}>
      <h3 id={heading} class="text-xs font-medium text-muted-foreground uppercase tracking-wider mb-2">T3 Code</h3>
      <div class="space-y-2 text-sm">
        <div class="flex items-center justify-between gap-3">
          <p ref={state} tabindex="-1" class="flex min-w-0 items-center gap-1.5 rounded-sm outline-offset-4">
            {rows().length ? "Following" : status() ? status()?.unavailable ? "Unavailable" : "Not following" : busy() ? "Checking…" : "Unavailable"}
          </p>
          <Show when={status() && !status()?.unavailable}>
            <button class={rowAction} aria-label="Follow in T3 Code" onClick={() => {
              setOpen(true);
              void request();
            }}>{rows().length ? "Add chat" : "Follow"}</button>
          </Show>
          <Show when={!status() && !busy()}><button class={rowAction} onClick={() => void request()}>Retry</button></Show>
        </div>
        <Index each={rows()}>{subscription => (
          <div class="space-y-2 rounded-md border border-border p-3" classList={{ "ring-2 ring-primary": search.follow === subscription().id }}
            ref={el => {
              if (search.follow === subscription().id) requestAnimationFrame(() => el.scrollIntoView({ block: "center" }));
            }}>
            <div class="flex items-center justify-between gap-2">
              <span class="flex items-center gap-1.5 font-medium">
                <Show when={subscription().problem} fallback={<><IconCheck class="size-4 text-primary" />Active</>}>
                  <IconWarning class="size-4 text-amber-500" />Needs attention
                </Show>
              </span>
              <button class={rowAction} aria-label="Stop following" disabled={busy()}
                onClick={() => void request({ stop: subscription().id })}>Stop</button>
            </div>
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
          </div>
        )}</Index>
        <a class="inline-block text-xs text-primary hover:underline" href={ROUTES.T3_FOLLOWING}>View all follows</a>
        <Show when={status()?.unavailable}>{reason => <p class="text-xs text-muted-foreground">{reason()}</p>}</Show>
        <Show when={!open() && error()}>{message => <p role="alert" class="break-words text-destructive">{message()}</p>}</Show>
      </div>
      <Dialog open={open()} onClose={close} title="Follow in T3 Code"
        description={props.title} class="max-w-md">
        <div class="space-y-4 text-sm">
          <Show when={status()}>{config => (
            <Show when={config().direct} fallback={<p><a href={ROUTES.T3_INTEGRATION} class="text-primary underline">Connect T3 Code</a> to choose a chat.</p>}>
              <ChooseChat discordDM={props.discordDM} source={props.source} conversationId={props.conversationId} busy={busy()} cancel={close}
                approve={target => void request({ target })} />
            </Show>
          )}</Show>
          <Show when={error()}>{message => <p role="alert" class="text-destructive">{message()}</p>}</Show>
        </div>
      </Dialog>
    </section>
  );
}
