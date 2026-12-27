import { GMAIL_THREADS, GMAIL_DAYS } from "@platforms/google/gmail/shared/preview";
import { OAUTH_WEB_CALLBACK, type GoogleHealthConnectionInfo } from "@shared/oauth";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { connectGoogle, disconnectGmail, type SyncSourceInfo } from "../../lib/api";

function outcome(gmail: boolean) {
  switch (new URLSearchParams(window.location.search).get("connection")) {
    case "connected": return gmail ? "Gmail connected. Enable syncing below to start the preview." : "Google Health connected. Changes take effect on the next sync.";
    case "cancelled": return "Sign-in cancelled. Your connection is unchanged.";
    case "incomplete": return "Allow profile, sleep, activity and health metrics to connect. Location is optional. Your connection is unchanged.";
    case "account": return "Reconnect with the same Google account. Your connection is unchanged.";
    case "expired": return "Sign-in expired. Start again in this browser.";
    case "failed": return gmail ? "Couldn’t verify Gmail. Check access and try again." : "Couldn’t verify Google Health. Try again. Your connection is unchanged.";
  }
}

export default function GoogleConnection(props: {
  connection?: GoogleHealthConnectionInfo;
  source: "gmail" | "google-health";
  status: SyncSourceInfo["authStatus"];
}) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [client, setClient] = createSignal<File>();
  const connected = () => props.status === "connected";
  const needsClient = () => props.status === "not-configured";
  const gmail = () => props.source === "gmail";
  const webConnected = () => gmail() ? connected() : props.connection?.webConnected;
  const result = outcome(gmail());
  async function disconnect() {
    if (busy() || !window.confirm("Stop syncing Gmail and remove the local preview? Your mailbox will stay unchanged.")) return;
    setBusy(true);
    try {
      await disconnectGmail();
      window.location.reload();
    } catch {
      setError("Couldn’t disconnect Gmail. Try again.");
      setBusy(false);
    }
  }
  onMount(() => {
    if (!result) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("connection");
    window.history.replaceState(window.history.state, "", url);
  });
  const controller = new AbortController();
  const reset = () => setBusy(false);
  onMount(() => window.addEventListener("pageshow", reset));
  onCleanup(() => {
    controller.abort();
    window.removeEventListener("pageshow", reset);
  });

  async function connect() {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      const url = await connectGoogle(props.source, client(), controller.signal);
      if (!controller.signal.aborted) window.location.assign(url);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Couldn’t start sign-in.");
      setBusy(false);
    }
  }

  return (
    <section class="mb-6 rounded-lg border border-border bg-card text-sm" aria-label="Google account">
      <div class="flex flex-wrap items-center justify-between gap-3 p-4">
        <div>
          <h2 class="font-medium">Google account</h2>
          <p class="mt-1 text-muted-foreground">
            {gmail() ? "Google grants read-only access to the whole mailbox. Timeline previews recent conversations you’ve sent mail in." :
              connected() && props.connection?.newPermissions ?
              "New permissions available" : "Manage read-only access to your health data with Google."}
          </p>
        </div>
        <button type="button" onClick={connect} disabled={busy() || (needsClient() && !client())}
          class="rounded-md border border-primary/40 px-3 py-1.5 font-medium text-primary enabled:hover:bg-primary/10 disabled:opacity-50">
          {busy() ? "Opening Google…" : connected() && props.connection?.newPermissions ? "Reauthorize" :
            !connected() && !webConnected() ? "Connect with Google" : "Reconnect"}
        </button>
      </div>
      <div class="border-t border-border px-4 py-3">
        <Show when={gmail()} fallback={<>
          <h3 class="font-medium">Workout routes</h3>
          <p class="mt-1 text-muted-foreground">
            {connected() && props.connection?.workoutRoutes ?
            "Location granted. To stop importing GPS routes, remove access in your Google account and reconnect without location." :
            "Allow location on Google’s consent screen to save GPS routes for past and future workouts in Timeline and its backups. Skip it to sync workout summaries only."}
          </p>
        </>}>
            <h3 class="font-medium">Private preview</h3>
            <p class="mt-1 text-muted-foreground">Up to {GMAIL_THREADS} threads from the last {GMAIL_DAYS} days. Timeline keeps subjects, participants and short excerpts locally, outside AI summaries, MCP and Timeline backups. Agents can separately request a one-time Gmail search. You can approve the search and share matching email text in one step or review the results first.</p>
            <Show when={connected()}>
              <button type="button" class="mt-2 text-primary hover:underline" disabled={busy()} onClick={disconnect}>Disconnect and clear preview</button>
            </Show>
          </Show>
      </div>
      <details class="border-t border-border px-4 py-3" open={!webConnected()}>
        <summary class="cursor-pointer text-muted-foreground">Google Cloud setup</summary>
        <p class="my-2">
          Enable the {gmail() ? "Gmail" : "Google Health"} API. Add this authorized redirect URI to your
          {" "}<a class="text-primary underline" href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer">Google Cloud web client</a>.
        </p>
        <code class="block select-all break-all rounded bg-background p-2">{window.location.origin}{OAUTH_WEB_CALLBACK}</code>
        <p class="my-2 text-muted-foreground">
          {gmail() ? "Use a separate Web application client for Gmail and select its downloaded JSON here." :
            "Already using a web client? Register the URI before signing in. Otherwise, create a Web application client and select its downloaded JSON here."}
        </p>
        <input type="file" aria-label="Google web client JSON" accept=".json,application/json" disabled={busy()}
          class="w-full file:mr-2 file:rounded file:border file:border-border file:px-2 file:py-1"
          onChange={e => { setClient(e.currentTarget.files?.[0]); setError(""); }} />
      </details>
      <Show when={error() || result}>
        {message => <p role="status" class="border-t border-border px-4 py-3" classList={{ "text-red-400": !!error() }}>{message()}</p>}
      </Show>
    </section>
  );
}
