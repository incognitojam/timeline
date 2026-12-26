import { DISCORD_TASK_PROMPT, DISCORD_REPLAY_KEY, type DiscordSubscription } from "@platforms/discord/shared/subscription";
import { createSignal, onMount, Show } from "solid-js";
import { discordFollowRequest, discordSubscription } from "../../lib/api";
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

export default function DiscordFollow(props: { conversationId: string; title: string }) {
  const [open, setOpen] = createSignal(false);
  const [status, setStatus] = createSignal<DiscordSubscription>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [copy, setCopy] = createSignal("Copy setup prompt");

  async function request(change?: { webhook: string } | { stop: string }) {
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
  const unavailable = () => {
    const value = status();
    return value && !value.active ? value.unavailable : undefined;
  };
  const current = () => {
    const value = status();
    return value?.active ? value : undefined;
  };

  return (
    <>
      <button class={secondary} onClick={() => {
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
              <Show when={status()}>
                <Show when={!unavailable()} fallback={<p>{unavailable()}</p>}>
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
            }>{(subscription) => (
              <>
                <p>New posts go to the connected T3 chat after Discord syncs.</p>
                <p class="text-muted-foreground">
                  <Show when={subscription().lastAccepted} fallback="Waiting for the first delivery.">
                    {(time) => <>Last accepted by T3 · {new Date(time()).toLocaleString()}</>}
                  </Show>
                </p>
                <Show when={subscription().problem}>{(problem) => <p role="alert">{problem()}</p>}</Show>
                <p class="text-xs text-muted-foreground">Stopping prevents future sends. It leaves the T3 task and posts already sent in place.</p>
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
