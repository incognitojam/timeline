import * as Combobox from "@kobalte/core/combobox";
import { BOT_SECRET, type BackfillChannel, type BackfillCommand, type BackfillResponse, type BackfillRun } from "@platforms/discord/shared/backfill";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { SecretField } from "../../components/SyncSourceConfigurationForm";
import { discordBackfill, saveSecret, type SyncSourceInfo } from "../../lib/api";
import { discordServerSettings } from "../../lib/sync-source-draft";
import { IconChevronDown } from "../../ui/icons";

const input = "mt-1 w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const button = "rounded-md border border-border px-3 py-2 font-medium disabled:opacity-50";
const label = { running: "Running", stopping: "Stopping…", stopped: "Stopped", complete: "Finished", failed: "Failed" };

function invite(applicationId: string, guild: string) {
  const permissions = (1 << 10) | (1 << 16); // View Channel and Read Message History
  const query = new URLSearchParams({
    client_id: applicationId, scope: "bot", permissions: String(permissions),
    guild_id: guild, disable_guild_select: "true", integration_type: "0",
  });
  return `https://discord.com/oauth2/authorize?${query}`;
}

function ChannelPicker(props: {
  channels: BackfillChannel[];
  selected: string;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const counts = createMemo(() => {
    const names = new Map<string, number>();
    for (const c of props.channels) names.set(c.name, (names.get(c.name) ?? 0) + 1);
    return names;
  });
  const name = (c: BackfillChannel) => {
    const label = c.thread ? c.name : `#${c.name}`;
    return counts().get(c.name) === 1 ? label : `${label} · ${c.id}`;
  };
  const selected = createMemo(() => props.channels.find(c => c.id === props.selected) ?? null);
  const selectedLabel = () => {
    const current = selected();
    return current && name(current);
  };
  return (
    <Combobox.Root<BackfillChannel>
      options={props.channels} optionValue="id" optionLabel={name} optionTextValue={name}
      value={selected()}
      onChange={c => props.onSelect(c?.id ?? "")}
      onInputChange={value => {
        if (value === selectedLabel()) return;
        const id = value.trim();
        props.onSelect(props.channels.some(c => c.id === id) ? id : "");
      }}
      defaultFilter={(c, query) => {
        if (query === selectedLabel()) return true;
        const term = query.trim().toLowerCase();
        return name(c).toLowerCase().includes(term) || c.id.includes(term);
      }}
      disabled={props.disabled} triggerMode="focus" noResetInputOnBlur allowsEmptyCollection
      itemComponent={({ item }) => (
        <Combobox.Item item={item} class="flex cursor-pointer items-center gap-2 rounded px-2 py-2 data-[highlighted]:bg-accent data-[selected]:text-primary">
          <Combobox.ItemLabel class="min-w-0 flex-1 wrap-anywhere">{name(item.rawValue)}</Combobox.ItemLabel>
          <Show when={item.rawValue.thread}><span class="text-xs text-muted-foreground">Thread</span></Show>
        </Combobox.Item>
      )}
    >
      <Combobox.Label>Channel or thread</Combobox.Label>
      <Combobox.Control class={`${input} flex items-center gap-1 focus-within:ring-2 focus-within:ring-ring data-[disabled]:opacity-50`}>
        <Combobox.Input class="min-w-0 flex-1 bg-transparent outline-none" placeholder="Search by name or paste ID" />
        <Combobox.Trigger><IconChevronDown class="size-4" /></Combobox.Trigger>
      </Combobox.Control>
      <Combobox.Portal>
        <Combobox.Content class="z-50 w-(--kb-popper-anchor-width) rounded-md border border-border bg-card p-1 text-sm shadow-lg">
          <Combobox.Listbox class="peer max-h-[min(15rem,calc(var(--kb-popper-content-available-height)-12px))] overflow-y-auto overscroll-contain outline-none" />
          <p class="hidden p-2 text-muted-foreground peer-empty:block">No matching channels or threads.</p>
        </Combobox.Content>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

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
  const [access, setAccess] = createSignal<BackfillResponse["access"]>();
  const channels = () => {
    const result = access();
    return result?.joined ? result.channels : undefined;
  };
  const installId = () => {
    const result = access();
    return result && !result.joined ? result.applicationId : undefined;
  };
  const [saving, setSaving] = createSignal(false);
  const [pending, setPending] = createSignal<BackfillCommand["action"]>();
  const busy = () => !!pending() || saving();
  let checkedRevision: BackfillResponse["botRevision"];
  const [error, setError] = createSignal("");
  const [accessError, setAccessError] = createSignal(false);
  const [interrupted, setInterrupted] = createSignal(false);
  const active = () => run()?.state === "running" || run()?.state === "stopping";
  const selected = () => bot() && props.source.enabled && servers().some(s => s.id === guild());
  const ready = () => selected() && channels()?.some(c => all() || c.id === channel());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  function refreshBot() {
    if (props.visible && access() && !active()) void send({ action: "status" });
  }
  window.addEventListener("focus", refreshBot);
  onCleanup(() => {
    window.removeEventListener("focus", refreshBot);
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

  function receive(action: BackfillCommand["action"], result: BackfillResponse) {
    if (action === "access") {
      if (!result.access) throw new Error("Could not check bot access.");
      checkedRevision = result.botRevision;
      setAccess(result.access);
      return;
    }
    if (action === "preview") {
      if (checkedRevision !== result.botRevision) {
        selectServer("");
        throw new Error("Bot token changed. Choose the server again.");
      }
      setPreview(result.preview);
      setRun(undefined);
      return;
    }
    if (action === "status") {
      if (bot() !== result.bot || (access() && checkedRevision !== result.botRevision)) selectServer("");
      setBot(result.bot);
    }
    const next = result.run;
    const previous = run();
    if (next || active()) setInterrupted(!next);
    if (next?.state === "failed" && (previous?.state !== "failed" || previous.id !== next.id)) {
      setAccess(undefined);
      setPreview(undefined);
    }
    setRun(next);
    if (active() || action === "start") setPreview(undefined);
  }

  async function send(command: BackfillCommand) {
    if (busy() && command.action !== "stop") return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    clearTimeout(timer);
    setPending(command.action);
    setError("");
    try {
      const result = await discordBackfill(command, controller.signal);
      if (controller.signal.aborted) return;
      receive(command.action, result);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (command.action === "status" || command.action === "start") {
        setAccess(undefined);
        setPreview(undefined);
      }
      setAccessError(command.action === "access");
      setError(err instanceof Error ? err.message : "Could not check progress.");
    } finally {
      if (request === controller) setPending(undefined);
      if (!controller.signal.aborted && active()) timer = setTimeout(() => send({ action: "status" }), 3000);
    }
  }

  function selectServer(id: string) {
    reset();
    setAccess(undefined);
    if (id !== guild()) {
      setGuild(id);
      setAll(false);
      setChannel("");
    }
    if (id) void send({ action: "access", guild: id });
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
                <p class="break-words font-medium">{label[current().state]} · {servers().find(s => s.id === current().guild)?.name || current().guild} · {current().channel === "all" ? "All channels" : current().channelName || current().channel}</p>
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
          <Show when={props.source.enabled && servers().length} fallback={<p>Enable Discord sync and a server first.</p>}>
            <Show when={pending() === "status" && bot() === undefined}>
              <p role="status" class="text-muted-foreground">Loading servers…</p>
            </Show>
          </Show>
          <Show when={bot() !== undefined}>
            <div class="grid items-center gap-2 sm:grid-cols-[1fr_auto]">
              <SecretField id="discord-backfill-bot" label={BOT_SECRET.label} canSet={true} disabled={busy()}
                source={bot() ?? null}
                description={bot() === "environment" ? "Set in the environment file." :
                  "Saved on this host for future runs, outside Timeline backups. Remove it when finished."}
                onSave={async value => {
                  setSaving(true);
                  try {
                    await saveSecret(BOT_SECRET.name, value, null);
                    selectServer("");
                    setBot(value === null ? null : "store");
                  } finally {
                    setSaving(false);
                  }
                }} />
            </div>
          </Show>
          <Show when={bot()}>
            <fieldset disabled={busy() || !props.source.enabled} class="grid min-w-0 gap-3 sm:grid-cols-2">
              <label class="min-w-0">Server
                <select class={input} value={guild()} onChange={e => selectServer(e.currentTarget.value)}>
                  <option value="">Choose a server</option>
                  <For each={servers()}>{s => <option value={s.id} selected={guild() === s.id}>{s.name || s.id}</option>}</For>
                </select>
              </label>
              <Show when={selected() && channels()}>{choices => (
                <Show when={choices().length} fallback={<p class="self-center text-muted-foreground">No synced channels or threads on this server.</p>}>
                  <div class="min-w-0">
                    <Show when={!all()} fallback={
                      <label>Channel or thread
                        <input class={`${input} text-muted-foreground`} disabled value={`All synced (${choices().length.toLocaleString()})`} />
                      </label>
                    }>
                      <ChannelPicker channels={choices()} selected={channel()} disabled={busy()}
                        onSelect={id => { reset(); setChannel(id); }} />
                    </Show>
                    <label class="mt-2 flex items-center gap-2">
                      <input type="checkbox" checked={all()} onChange={e => { reset(); setChannel(""); setAll(e.currentTarget.checked); }} />All channels and threads
                    </label>
                  </div>
                </Show>
              )}</Show>
            </fieldset>
            <Show when={selected()}>
              <div role="status" class="flex flex-wrap items-center gap-x-4 gap-y-2">
                <Show when={access()?.joined}>
                  <span class="text-green-400">Bot is in this server</span>
                </Show>
                <Show when={!busy() && installId()}>{id => (
                  <>
                    <div class="w-full space-y-1">
                      <p>The bot can’t access this server.</p>
                      <p class="text-xs text-muted-foreground">Discord will ask for View Channel and Read Message History.</p>
                    </div>
                    <a class="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground" target="_blank" rel="noopener noreferrer"
                      href={invite(id(), guild())}>Add bot to server ↗</a>
                  </>
                )}</Show>
                <Show when={pending() === "access"} fallback={
                  <button type="button" class="text-xs text-muted-foreground underline" disabled={busy()}
                    onClick={() => selectServer(guild())}>Check again</button>
                }>Checking bot access…</Show>
              </div>
            </Show>
          </Show>
          <Show when={selected() && channels()?.length}>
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
            <Show when={preview()?.stats.candidates}>
              <p class="text-xs text-muted-foreground">Channel permissions are checked during the run. Private threads may need a separate invite.</p>
            </Show>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <button type="button" class={button} disabled={busy() || !ready()} onClick={check}>{preview() ? "Preview again" : "Preview"}</button>
              <Show when={preview()?.stats.candidates ? preview() : undefined}>
                {p => (
                  <button type="button" class="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground disabled:opacity-50"
                    disabled={busy() || !ready()} onClick={() => start(p().id)}>Backfill {p().stats.candidates.toLocaleString()} {p().stats.candidates === 1 ? "list" : "lists"}</button>
                )}
              </Show>
            </div>
          </Show>
        </Show>
        <Show when={error()}>
          <p role="alert" class="text-destructive">
            {error()} <Show when={!accessError()}>
              <button type="button" class="underline" disabled={busy()} onClick={() => send({ action: "status" })}>Check progress</button>
            </Show>
          </p>
        </Show>
      </section>
    </Show>
  );
}
