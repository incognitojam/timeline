import { BOT_SECRET, type BackfillCommand, type BackfillResponse, type BackfillRun } from "@platforms/discord/shared/backfill";
import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { SecretField } from "../../components/SyncSourceConfigurationForm";
import { discordBackfill, saveSecret, type SyncSourceInfo } from "../../lib/api";
import { discordServerSettings } from "../../lib/sync-source-draft";

const input = "mt-1 w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const button = "rounded-md border border-border px-3 py-2 font-medium disabled:opacity-50";
const label = { running: "Running", stopping: "Stopping…", stopped: "Stopped", complete: "Finished", failed: "Failed" };

export default function DiscordMaintenance(props: {
  source: SyncSourceInfo;
  visible: boolean;
  onProgress: (progress: string | undefined) => void;
}) {
  const servers = () => discordServerSettings(props.source).filter(server => server.sync !== "off");
  const [guild, setGuild] = createSignal("");
  const [channel, setChannel] = createSignal("");
  const [all, setAll] = createSignal(false);
  const [preview, setPreview] = createSignal<BackfillResponse["preview"]>();
  const [run, setRun] = createSignal<BackfillRun>();
  const [bot, setBot] = createSignal<BackfillResponse["bot"]>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [interrupted, setInterrupted] = createSignal(false);
  const active = () => run()?.state === "running" || run()?.state === "stopping";
  const ready = () => props.source.enabled && servers().some(s => s.id === guild()) && (all() || /^[1-9]\d{0,19}$/.test(channel()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  onCleanup(() => {
    request?.abort();
    clearTimeout(timer);
    props.onProgress(undefined);
  });

  // A run can outlive this page. Check once on entry over HTTPS, then poll
  // only while a run is active, including on the other two tabs.
  createEffect(on(() => props.visible, (visible, previous) => {
    if (visible || (previous === undefined && window.location.protocol === "https:")) {
      void send({ action: "status" });
    }
  }));

  const skipped = () => {
    const stats = run()?.stats;
    return stats ? stats.changed + stats.denied + stats.unavailable + stats.invalid + stats.raced : 0;
  };
  const checked = () => (run()?.stats.saved ?? 0) + skipped();
  createEffect(() => {
    const total = run()?.stats.candidates;
    props.onProgress(active() && total ? Math.floor(100 * checked() / total) + "%" : undefined);
  });

  function reset() {
    setPreview(undefined);
    setInterrupted(false);
    setError("");
  }

  async function send(command: BackfillCommand) {
    if (busy() && command.action !== "stop") return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    clearTimeout(timer);
    setBusy(true);
    setError("");
    try {
      const result = await discordBackfill(command, controller.signal);
      if (controller.signal.aborted) return;
      if (command.action === "status") setBot(result.bot);
      if (command.action === "preview") {
        setPreview(result.preview);
        setRun(undefined);
      } else {
        if (result.run || active()) setInterrupted(!result.run);
        setRun(result.run);
        if (active() || command.action === "start") setPreview(undefined);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Could not check progress.");
    } finally {
      if (request === controller) setBusy(false);
      if (!controller.signal.aborted && active()) timer = setTimeout(() => send({ action: "status" }), 3000);
    }
  }

  function check() {
    reset();
    void send({ action: "preview", guild: guild(), channel: all() ? "all" : channel() });
  }

  function start(id: string) {
    void send({ action: "start", id });
  }

  return (
    <Show when={props.visible}>
      <section class="space-y-4 rounded-lg border border-border bg-card p-4 text-sm">
        <div>
          <h3 class="font-medium">Backfill reaction authors</h3>
          <p class="mt-1 text-muted-foreground">Find who reacted to messages older than a week. Existing lists stay untouched.</p>
        </div>
        <Show when={run()}>
          {current => {
            const stats = () => current().stats;
            return (
              <div class="space-y-2 rounded-md bg-muted p-3" role="status">
                <p class="break-words font-medium">{label[current().state]} · {servers().find(s => s.id === current().guild)?.name || current().guild} · {current().channel === "all" ? "All channels" : current().channel}</p>
                <progress class="w-full accent-primary" max={stats().candidates} value={checked()} aria-label="Reaction lists checked" />
                <p>{checked().toLocaleString()} of {stats().candidates.toLocaleString()} checked · {stats().saved.toLocaleString()} saved · {skipped().toLocaleString()} skipped</p>
                <Show when={stats().denied}><p>Access denied for {stats().denied} lists. Check the bot’s channel permissions.</p></Show>
                <Show when={current().failure}><p>{current().failure}</p></Show>
                <Show when={active()} fallback={<p class="text-muted-foreground">Preview again to check what remains.</p>}>
                  <p class="text-muted-foreground">You can leave this page. Stopping keeps saved results.</p>
                  <button type="button" class={button} disabled={current().state === "stopping"} onClick={() => send({ action: "stop", id: current().id })}>Stop</button>
                </Show>
              </div>
            );
          }}
        </Show>
        <Show when={!active()}>
          <Show when={interrupted()}>
            <p role="status">Worker restarted. Preview again to resume.</p>
          </Show>
          <Show when={!props.source.enabled || !servers().length}>
            <p>Enable Discord sync and a server first.</p>
          </Show>
          <fieldset disabled={busy() || !props.source.enabled} class="grid min-w-0 gap-3 sm:grid-cols-2">
            <label class="min-w-0">Server
              <select class={input} value={guild()} onChange={e => { reset(); setAll(false); setChannel(""); setGuild(e.currentTarget.value); }}>
                <option value="">Choose a server</option>
                <For each={servers()}>{s => <option value={s.id} selected={guild() === s.id}>{s.name || s.id}</option>}</For>
              </select>
            </label>
            <div>
              <label>Channel or thread ID
                <input class={input} disabled={all()} inputmode="numeric" placeholder="Paste ID from Discord" value={channel()}
                  onInput={e => { reset(); setChannel(e.currentTarget.value.trim()); }} />
              </label>
              <label class="mt-2 flex items-center gap-2">
                <input type="checkbox" checked={all()} onChange={e => { reset(); setChannel(""); setAll(e.currentTarget.checked); }} />All channels and threads
              </label>
            </div>
          </fieldset>
          <Show when={preview()}>
            {p => {
              const stats = () => p().stats;
              return (
                <div class="rounded-md bg-muted p-3" role="status">
                  <p class="font-medium">{stats().candidates.toLocaleString()} missing {stats().candidates === 1 ? "list" : "lists"} across {stats().messages.toLocaleString()} {stats().messages === 1 ? "message" : "messages"}</p>
                  <p class="text-xs text-muted-foreground">About {(stats().channels + 2 * stats().candidates).toLocaleString()} Discord requests · Local preview only</p>
                </div>
              );
            }}
          </Show>
          <Show when={bot() !== undefined && (bot() || preview()?.stats.candidates)}>
            <div class="grid items-center gap-2 sm:grid-cols-[1fr_auto]">
              <SecretField id="discord-backfill-bot" label={BOT_SECRET.label} canSet={true} disabled={busy()}
                source={bot() ?? null}
                description={bot() === "environment" ? "Set in the environment file." :
                  "Saved on this host for future runs, outside Timeline backups. Remove it when finished."}
                onSave={async value => {
                  await saveSecret(BOT_SECRET.name, value, null);
                  setBot(value === null ? null : "store");
                }} />
            </div>
          </Show>
          <Show when={preview()?.stats.candidates}>
            <p class="text-xs text-muted-foreground">Only current reactions can be recovered. Give the bot View Channel and Read Message History where authorized, then remove it afterwards.</p>
          </Show>
          <div class="flex flex-wrap items-center justify-between gap-3">
            <button type="button" class={button} disabled={busy() || !ready()} onClick={check}>{preview() ? "Preview again" : "Preview"}</button>
            <Show when={preview()?.stats.candidates ? preview() : undefined}>
              {p => (
                <button type="button" class="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground disabled:opacity-50"
                  disabled={busy() || !ready() || !bot()} onClick={() => start(p().id)}>Backfill {p().stats.candidates.toLocaleString()} {p().stats.candidates === 1 ? "list" : "lists"}</button>
              )}
            </Show>
          </div>
        </Show>
        <Show when={error()}>
          <p role="alert" class="text-destructive">{error()} <button type="button" class="underline" onClick={() => send({ action: "status" })}>Check progress</button></p>
        </Show>
      </section>
    </Show>
  );
}
