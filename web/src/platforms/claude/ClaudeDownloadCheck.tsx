import { createSignal, onCleanup } from "solid-js";
import { checkClaudeDownload } from "../../lib/api";

export default function ClaudeDownloadCheck() {
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal("");
  const controller = new AbortController();
  onCleanup(() => controller.abort());

  async function run() {
    if (busy()) return;
    setBusy(true);
    setMessage("Waiting for the test ZIP on the Mac…");
    try {
      setMessage(await checkClaudeDownload(controller.signal));
    } catch {
      setMessage("The download check was interrupted. You can still select ZIPs manually.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details class="mt-4 text-sm">
      <summary class="cursor-pointer text-muted-foreground">Test automatic downloads</summary>
      <p class="mt-2">
        Opens the default browser on the Mac hosting Timeline and downloads one small test ZIP.
        Timeline checks only that file in Downloads. No Claude links are used. You can delete the test file afterwards.
      </p>
      <button type="button" onClick={run} disabled={busy()}
        class="mt-3 rounded-md border border-border px-3 py-2 enabled:hover:bg-accent disabled:opacity-50">
        Run test on Mac
      </button>
      <p class="mt-2 text-muted-foreground" role="status">{message()}</p>
    </details>
  );
}
