import { isLocalT3McpUrl, T3_AGENT_LABEL, T3_LOCAL_MCP_URL, type T3Workspace } from "@shared/t3-integration";
import { A, useSearchParams } from "@solidjs/router";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { filterFollow, fetchT3Integration, type T3Action, updateT3Integration } from "../lib/api";
import { queryKeys } from "../lib/queries";
import { ROUTES } from "../lib/routes";
import { IconCheck, IconChevronLeft, IconT3Code } from "../ui/icons";

const button = "shrink-0 rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const primary = `${button} bg-primary text-primary-foreground enabled:hover:bg-primary/90`;
const secondary = `${button} border border-border enabled:hover:bg-accent`;
const available = (row: T3Workspace) => row.status === "missing" || row.status === "needs-mcp";

function outcome(value: unknown) {
  switch (value) {
    case "permissions": return "Choose Full access in T3 Code to let Timeline set up projects.";
    case "expired": return "Sign-in expired. Try again in the same browser.";
    case "failed": return "Couldn’t verify T3 Code. Check the local MCP URL and try again.";
    case "cancelled": return "Sign-in cancelled. Your connection is unchanged.";
  }
}

function FilterDetails(props: { id: string }) {
  const [stopping, setStopping] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const client = useQueryClient();
  const queryKey = ["filterFollow", props.id];
  const info = createQuery(() => ({
    queryKey, queryFn: ({ signal }) => filterFollow(props.id, "GET", signal), retry: false, gcTime: 0,
  }));
  async function stop() {
    setStopping(true);
    try {
      client.setQueryData(queryKey, await filterFollow(props.id, "DELETE", controller.signal));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t stop following.");
      setStopping(false);
    }
  }
  return <section class="space-y-2 rounded-lg border border-border p-4">
    <h2 class="font-medium">Event filter</h2>
    <Show when={error() || info.error?.message}>{message => <p role="alert">{message()}</p>}</Show>
    <Show keyed when={info.data}>{row => {
      if ("stopped" in row) return <p role="status">Stopped following. An update already in flight may still arrive.</p>;
      return <>
        <p class="break-words text-base font-medium">{row.description}</p>
        <p class="text-muted-foreground">{row.project} → {row.chat}</p>
        <button type="button" class={secondary} disabled={stopping()} onClick={stop}>Stop</button>
      </>;
    }}</Show>
  </section>;
}

export default function T3IntegrationView() {
  const [params, setParams] = useSearchParams();
  const [error, setError] = createSignal(outcome(params.connection));
  const [pending, setPending] = createSignal<T3Action["action"]>();
  const client = useQueryClient();
  const query = createQuery(() => ({
    queryKey: ["t3Integration"],
    queryFn: ({ signal }) => fetchT3Integration(signal),
    retry: false,
    gcTime: 0,
  }));
  const busy = () => !!pending() || query.isFetching;
  const controller = new AbortController();
  const reset = () => setPending(undefined);
  onMount(() => {
    if (params.connection) setParams({ connection: undefined }, { replace: true, scroll: false });
    window.addEventListener("pageshow", reset);
  });
  onCleanup(() => {
    controller.abort();
    window.removeEventListener("pageshow", reset);
  });

  async function update(action: T3Action) {
    if (busy()) return;
    setError(undefined);
    setPending(action.action);
    try {
      if (action.action === "connect" && !isLocalT3McpUrl(action.url)) {
        throw new Error("Enter the local MCP URL from T3 Code on this Mac.");
      }
      const result = await updateT3Integration(action, controller.signal);
      if (controller.signal.aborted) return;
      if (action.action === "connect") {
        const redirect = result.url && URL.canParse(result.url) && new URL(result.url);
        if (!redirect || redirect.username || redirect.password || redirect.origin !== new URL(action.url).origin ||
          redirect.pathname !== "/oauth/mcp/authorize") {
          throw new Error("Couldn’t start sign-in on this Mac.");
        }
        window.location.assign(redirect.href);
        return;
      }
      if (action.action === "disconnect" && !result.revoked) {
        setError("Disconnected locally. Revoke Timeline in T3 Code under Settings → Sharing & access.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t update T3 Code settings.");
    }
    // A bulk add can have succeeded for some projects before a failure.
    if (action.action !== "connect" && !controller.signal.aborted) {
      void client.invalidateQueries({ queryKey: queryKeys.mcpTokens() });
      await query.refetch();
    }
    reset();
  }

  return (
    <div class="h-full overflow-auto">
      <div class="mx-auto max-w-3xl space-y-6 px-4 pt-6 pb-12 text-sm">
        <A href={ROUTES.SETTINGS} class="inline-flex items-center gap-1 text-primary hover:underline">
          <IconChevronLeft class="size-4" aria-hidden /> Settings
        </A>
        <header class="flex items-start gap-3">
          <span class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <IconT3Code class="size-6" aria-hidden />
          </span>
          <div>
            <h1 class="font-display text-2xl font-medium">T3 Code</h1>
            <p class="mt-1 text-muted-foreground">Use your Claude projects and Timeline memories in T3 Code.</p>
          </div>
        </header>

        <Show keyed when={typeof params.follow === "string" && params.follow}>{id => <FilterDetails id={id} />}</Show>
        <Show when={error() || query.error?.message || query.data?.error}>
          {message => <p role="alert" class="text-destructive">{message()}</p>}
        </Show>
        <Show when={query.isError || query.data?.error}>
          <button type="button" class={secondary} disabled={busy()} onClick={() => { setError(undefined); void query.refetch(); }}>Try again</button>
        </Show>
        <Show when={!query.isError && query.data}>
          {data => {
            const connected = () => data().connection.state === "connected";
            const expired = () => data().connection.state === "expired";
            const [manualUrl, setManualUrl] = createSignal<string>();
            const detectedUrl = () => manualUrl() === undefined && data().connection.detectedUrl;
            const projects = () => data().workspaces;
            const missing = () => projects().filter(available);
            const blocked = () => busy() || !!data().restoreAccess || !!data().error;
            return (
              <>
                <section class="divide-y divide-border rounded-lg border border-border bg-card" aria-label="Connection">
                  <Show when={connected()} fallback={
                    <form class="space-y-3 p-4" onSubmit={event => {
                      event.preventDefault();
                      const url = detectedUrl() || new FormData(event.currentTarget).get("url");
                      if (typeof url === "string") void update({ action: "connect", url: url.trim() });
                    }}>
                      <Show when={expired()}>
                        <p class="font-medium">Reconnect to add projects or resume direct Discord deliveries. Existing projects keep their MCP settings.</p>
                      </Show>
                      <Show when={detectedUrl()} fallback={
                        <p>Open T3 Code on the Mac running Timeline and try again there. If the port differs, change it below to match <strong>Version</strong> in T3 Code’s Settings → Sharing &amp; access.</p>
                      }>
                        <p>Found T3 Code on the Mac running Timeline. Open this page on that Mac to connect.</p>
                      </Show>
                      <div class="flex flex-wrap items-center gap-2">
                        <Show when={!detectedUrl()}>
                          <input type="url" name="url" aria-label="Local T3 Code MCP URL" required
                            value={manualUrl() ?? data().connection.url ?? T3_LOCAL_MCP_URL}
                            onInput={event => setManualUrl(event.currentTarget.value)} disabled={busy()}
                            class="min-w-0 flex-1 basis-60 rounded-md border border-border bg-background px-3 py-2 focus-visible:ring-2 focus-visible:ring-ring" />
                        </Show>
                        <button type="submit" class={primary} disabled={busy()}>
                          {pending() === "connect" ? "Opening T3…" : expired() ? "Reconnect T3 Code" : "Connect T3 Code"}
                        </button>
                        <Show when={detectedUrl()}>
                          {url => <button type="button" class={button} disabled={busy()} onClick={() => setManualUrl(url())}>Use another URL</button>}
                        </Show>
                      </div>
                      <p class="text-xs text-muted-foreground">
                        Choose Full access. This lasts 30 days and also allows Timeline to start and manage T3 threads.
                        Timeline uses it for project setup and any Discord deliveries you approve here in Timeline.
                      </p>
                      <details>
                        <summary class="cursor-pointer text-primary">Where do I get a sign-in code?</summary>
                        <p class="mt-2">In T3 Code, open <strong>Settings → Sharing &amp; access → Authorized clients → Create link</strong>.
                          {" "}Leave <strong>Standard</strong> selected, choose <strong>Create link</strong>, then <strong>Copy code only</strong>.
                          {" "}Paste the code only on T3 Code’s sign-in page.</p>
                      </details>
                    </form>
                  }>
                    <div class="flex flex-wrap items-center justify-between gap-3 p-4">
                      <div>
                        <h2 class="flex items-center gap-2 font-medium">
                          <Show when={!data().error} fallback="Project setup unavailable">
                            <span class="size-2 rounded-full bg-emerald-500" /> Connected to T3 Code
                          </Show>
                        </h2>
                        <Show when={data().connection.expiresAt}>
                          {expires => <p class="mt-1 text-xs text-muted-foreground">Connection expires {new Date(expires()).toLocaleDateString(undefined, { dateStyle: "medium" })}. Existing projects keep their MCP settings.</p>}
                        </Show>
                      </div>
                      <button type="button" class={secondary} disabled={busy()}
                        onClick={() => void update({ action: "disconnect" })}>Disconnect</button>
                    </div>
                  </Show>
                  <Show when={connected() || data().automatic}>
                    <label class="flex cursor-pointer items-start gap-3 p-4">
                      <input type="checkbox" class="mt-0.5 size-4 shrink-0 accent-primary" checked={data().automatic}
                        disabled={busy() || (!data().automatic && blocked())}
                        onChange={event => {
                          const enabled = event.currentTarget.checked;
                          event.currentTarget.checked = data().automatic;
                          void update({ action: "automatic", enabled });
                        }} />
                      <span class="font-medium">Automatically add new projects
                        <span class="mt-1 block text-xs font-normal text-muted-foreground">
                          {expired() ? "Paused. You can opt in again after reconnecting." : data().restoreAccess ? "Requires Timeline MCP access." : "Future Claude and Memory projects will appear in T3 Code with Timeline MCP."}
                        </span>
                      </span>
                    </label>
                  </Show>
                </section>

                <Show when={data().restoreAccess}>
                  <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-4">
                    <div>
                      <p class="font-medium">Timeline MCP access needs restoring.</p>
                      <p class="mt-1 text-xs text-muted-foreground">Restoring access reconnects all managed projects.</p>
                    </div>
                    <button type="button" class={secondary} disabled={busy() || !projects().length} onClick={() => void update({ action: "restore" })}>Restore access</button>
                  </div>
                </Show>

                <section aria-labelledby="t3-projects">
                  <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
                    <h2 id="t3-projects" class="text-base font-medium">Projects <span class="ml-1 text-sm text-muted-foreground">{projects().length}</span></h2>
                    <Show when={connected() && !data().restoreAccess && missing().length > 1}>
                      <button type="button" class={primary} disabled={blocked()}
                        onClick={() => void update({ action: "add", ids: missing().map(row => row.id) })}>
                        {pending() === "add" ? "Setting up…" : `Set up ${missing().length} projects`}
                      </button>
                    </Show>
                  </div>
                  <p class="mb-4 text-muted-foreground">
                    Timeline MCP lets agents in these projects search your full Timeline history and save shared memories.
                  </p>
                  <ul class="divide-y divide-border rounded-lg border border-border bg-card">
                    <For each={projects()} fallback={<li class="p-4 text-muted-foreground">No workspaces yet. Import a Claude project or save a project in Memory.</li>}>
                      {row => (
                        <li class="flex items-center justify-between gap-3 px-4 py-3">
                          <div class="min-w-0 wrap-anywhere">
                            <div class="font-medium">{row.title}</div>
                            <div class="mt-0.5 font-mono text-xs text-muted-foreground">{row.folder}</div>
                          </div>
                          <Show when={connected() && !data().restoreAccess}>
                            <Switch>
                              <Match when={available(row)}>
                                <button type="button" class={secondary} disabled={blocked()}
                                  onClick={() => void update({ action: "add", ids: [row.id] })}>
                                  {row.status === "missing" ? "Add to T3" : "Enable MCP"}
                                </button>
                              </Match>
                              <Match when={row.status === "ready"}>
                                <span class="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                                  <IconCheck class="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden /> MCP ready
                                </span>
                              </Match>
                              <Match when={row.status === "archived" || row.status === "conflict"}>
                                <span class="text-right text-xs text-muted-foreground">{row.status === "archived" ? "Archived" : "Custom settings"}</span>
                              </Match>
                            </Switch>
                          </Show>
                        </li>
                      )}
                    </For>
                  </ul>
                  <p class="mt-3 text-xs text-muted-foreground">
                    Disconnecting stops project setup and pauses direct Discord deliveries. To stop MCP access for managed projects, revoke the {T3_AGENT_LABEL} token in{" "}
                    <A href={ROUTES.AGENT_ACCESS} class="underline hover:text-foreground">Agent access</A>.
                  </p>
                </section>
              </>
            );
          }}
        </Show>
      </div>
    </div>
  );
}
