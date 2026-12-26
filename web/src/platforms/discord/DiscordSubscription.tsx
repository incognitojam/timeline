import { DISCORD_TASK_PROMPT, DISCORD_REPLAY_KEY, type DiscordSubscription, type DiscordTarget, type T3Choice } from "@platforms/discord/shared/subscription";
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { ROUTES } from "../../lib/routes";
import { discordDestinations, discordFollowRequest, discordSubscription } from "../../lib/api";
import Dialog from "../../ui/Dialog";

const setup = `Create an enabled webhook task bound to this T3 chat for Discord updates from Timeline. Use replayKey "${DISCORD_REPLAY_KEY}" without coalescing or filters. Use this exact prompt: "${DISCORD_TASK_PROMPT}" Tell me where to copy the URL in Settings. Keep the secret URL out of chat.`;
const secondary = "text-sm rounded-md border border-border px-3 py-1.5 hover:bg-accent disabled:opacity-50";

export function DiscordFollowReview(props: {
  conversationId: string; title: string; follow: string; onClose: () => void;
}) {
  const [request, setRequest] = createSignal<{ chat: string; task: string }>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [approved, setApproved] = createSignal(false);

  onMount(async () => {
    try {
      setRequest(await discordFollowRequest(props.conversationId, props.follow));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t check this request.");
    }
  });

  async function decide(approve: boolean) {
    if (busy()) return;
    setBusy(true);
    try {
      await discordSubscription(props.conversationId, approve ? { approve: props.follow } : { decline: props.follow });
      if (approve) setApproved(true);
      else props.onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save this decision.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={() => { if (!busy()) props.onClose(); }}
      title={approved() ? "Following in T3 Code" : "Follow in T3 Code?"} class="max-w-md">
      <div class="space-y-4 text-sm">
        <Show when={!error()} fallback={<p role="alert">{error()}</p>}>
          <Show when={request()} fallback={<p>Checking request…</p>}>
            {(details) => (
              <>
                <dl class="rounded-lg bg-muted/50 p-3 space-y-3 break-words">
                  <div><dt class="text-xs text-muted-foreground">Discord conversation</dt>
                    <dd class="font-medium">{props.title}</dd>
                    <dd class="text-xs text-muted-foreground">ID {props.conversationId}</dd></div>
                  <div><dt class="text-xs text-muted-foreground">T3 chat named by the agent</dt>
                    <dd class="font-medium"><bdi>{details().chat}</bdi></dd>
                    <dd class="text-xs text-muted-foreground">Task ending in {details().task}</dd></div>
                </dl>
                <Show when={!approved()} fallback={<p>New posts will arrive after sync. Stop following from the conversation’s Info panel.</p>}>
                  <p>Only approve if you requested this in the receiving chat. Timeline can’t verify the chat name.</p>
                  <p>New posts only. T3 Connect and the chat’s AI provider receive usernames, times and text. No history or files. Each batch can use AI credits.</p>
                  <div class="flex flex-wrap justify-end gap-2">
                    <button class={secondary} disabled={busy()} onClick={() => void decide(false)}>Decline</button>
                    <button class="rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50"
                      disabled={busy()} onClick={() => void decide(true)}>Start following</button>
                  </div>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </Dialog>
  );
}

function optionTitle(item: T3Choice) {
  return item.title.normalize().replace(/\s+/g, " ").trim();
}

function Destination(props: {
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
    void discordDestinations(props.conversationId, props.projectId, controller.signal).then(setOptions, e => {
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
  conversationId: string;
  busy: boolean;
  cancel: () => void;
  approve: (target: DiscordTarget) => void;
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
      <p>Send new posts to an existing T3 chat after Discord syncs. This gives the chat no additional access to Timeline.</p>
      <fieldset class="min-w-0 space-y-3" disabled={props.busy}>
        <Destination conversationId={props.conversationId} onChoose={value => { setChat(undefined); setProject(value); }} />
        <Show when={project()} keyed fallback={<label class="block space-y-1.5"><span class="font-medium">Chat</span>
          <select disabled class="block w-full rounded-md border border-border bg-background px-3 py-2 opacity-60"><option>Choose a project first</option></select></label>}>
          {selected => <Destination conversationId={props.conversationId} projectId={selected.id} onChoose={setChat} />}
        </Show>
      </fieldset>
      <p class="text-xs leading-relaxed text-muted-foreground">The chat and its AI provider receive usernames, times and text. No history, files or other threads. Each batch can use AI credits.</p>
      <div class="flex justify-end gap-2">
        <button type="button" class={secondary} disabled={props.busy} onClick={props.cancel}>Cancel</button>
        <button class="rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50" disabled={!chat() || props.busy}>Start following</button>
      </div>
    </form>
  );
}

export default function DiscordFollow(props: { conversationId: string; title: string }) {
  const [open, setOpen] = createSignal(false);
  const [status, setStatus] = createSignal<DiscordSubscription>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [manual, setManual] = createSignal(false);
  const [copy, setCopy] = createSignal("Copy setup prompt");

  async function request(change?: { target: DiscordTarget } | { webhook: string } | { stop: string }) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      setStatus(await discordSubscription(props.conversationId, change));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t check this subscription.");
    } finally {
      setBusy(false);
    }
  }

  onMount(() => void request());
  const available = () => {
    const value = status();
    return value && !value.active ? value : undefined;
  };
  const current = () => {
    const value = status();
    return value?.active ? value : undefined;
  };

  return (
    <>
      <button class={secondary} onClick={() => {
        setManual(false);
        setCopy("Copy setup prompt");
        setOpen(true);
        void request();
      }}>
        {current()?.problem ? "T3 delivery needs attention" : current() ? "Following in T3 Code" : "Follow in T3 Code"}
      </button>
      <Dialog open={open()} onClose={() => setOpen(false)} title={current() ? "Following in T3 Code" : "Follow in T3 Code"}
        description={props.title} class="max-w-md">
        <div class="space-y-4 text-sm">
          <Show when={!busy() || status()} fallback={<p>Checking subscription…</p>}>
            <Show when={current()} fallback={
              <Show when={available()}>{config => (
                <Show when={!config().unavailable} fallback={<p>{config().unavailable}</p>}>
                  <Show when={!config().direct || manual()} fallback={
                    <ChooseChat conversationId={props.conversationId} busy={busy()} cancel={() => setOpen(false)}
                      approve={target => void request({ target })} />
                  }>
                    <Show when={!config().direct}><p><a href={ROUTES.T3_INTEGRATION} class="text-primary underline">Connect T3 Code</a> to choose a chat directly.</p></Show>
                    <Show when={config().manual !== false}>
                      <form class="space-y-4" onSubmit={(e) => {
                        e.preventDefault();
                        const input = e.currentTarget.elements.namedItem("webhook");
                        if (!(input instanceof HTMLInputElement) || !input.value.trim()) return;
                        void request({ webhook: input.value.trim() });
                        input.value = "";
                      }}>
                        <p>Send new posts from this conversation to one T3 chat after Discord syncs. No history, files or other threads.</p>
                        <div class="space-y-2">
                          <p class="font-medium">1. Paste the setup prompt into the receiving chat</p>
                          <button type="button" class={secondary} onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(setup);
                              setCopy("Copied");
                            } catch {
                              setError("Allow clipboard access and try again.");
                            }
                          }}>{copy()}</button>
                        </div>
                        <div class="space-y-2">
                          <label for="discord-hook" class="block font-medium">2. Paste the webhook URL here</label>
                          <p class="text-muted-foreground">Copy it from T3 Settings → Scheduled tasks. Check the destination chat before sharing.</p>
                          <input id="discord-hook" name="webhook" class="w-full rounded-md border border-border bg-background px-3 py-2"
                            type="password" autocomplete="off" required placeholder="T3 Connect webhook URL" />
                        </div>
                        <p class="text-xs leading-relaxed text-muted-foreground">Each batch starts an AI turn. Discord usernames, times and message text go through T3 Connect to the chat’s AI provider.</p>
                        <div class="flex justify-end gap-2">
                          <button type="button" class={secondary} onClick={() => setOpen(false)}>Cancel</button>
                          <button class="rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50" disabled={busy()}>Start following</button>
                        </div>
                      </form>
                    </Show>
                  </Show>
                  <Show when={config().direct && config().manual}>
                    <button class="text-xs text-muted-foreground underline hover:text-foreground" disabled={busy()}
                      onClick={() => { setError(""); setManual(v => !v); }}>
                      {manual() ? "Choose a chat instead" : "Use a webhook instead"}
                    </button>
                  </Show>
                </Show>
              )}</Show>
            }>{(subscription) => (
              <>
                <Show when={subscription().target} fallback={<p>New posts go to the connected T3 chat after Discord syncs.</p>}>
                  {target => <div class="rounded-lg bg-muted/50 p-3 break-words">
                    <p class="text-xs text-muted-foreground">{target().project.title}</p>
                    <p class="font-medium">{target().chat.title}</p>
                  </div>}
                </Show>
                <p class="text-muted-foreground">
                  <Show when={subscription().lastAccepted} fallback="Waiting for the first delivery.">
                    {(time) => <>Last accepted by T3 · {new Date(time()).toLocaleString()}</>}
                  </Show>
                </p>
                <Show when={subscription().problem}>{(problem) => <p role="alert">{problem()}</p>}</Show>
                <p class="text-xs text-muted-foreground">Stopping prevents future sends. Posts already sent{subscription().target ? "" : " and the T3 task"} stay in place.</p>
                <button class={secondary} disabled={busy()} onClick={() => void request({ stop: subscription().id })}>Stop following</button>
              </>
            )}</Show>
          </Show>
          <Show when={error()}><p role="alert" class="text-destructive">{error()}</p></Show>
        </div>
      </Dialog>
    </>
  );
}
