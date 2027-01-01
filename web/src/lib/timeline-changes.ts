import { createSignal, onCleanup, onMount } from "solid-js";
import { fetchAuthStatus, signalAuthRequired } from "./api";

export const CHANGE_REFRESH_INTERVAL_MS = 2000;
export const CHANGE_RETRY_DELAY_MS = 30_000;

const [change, setChange] = createSignal<"open" | "change" | null>(null, { equals: false });
let users = 0;
let stream: EventSource | undefined;
let timer: number | undefined;

function disconnect() {
  stream?.close();
  stream = undefined;
  clearTimeout(timer);
  setChange(null);
}

function connect() {
  if (document.hidden) return disconnect();
  if (stream) return;
  const source = new EventSource("/api/changes");
  stream = source;

  function retry() {
    disconnect();
    timer = window.setTimeout(connect, 3000);
    // EventSource hides the status, so a lapsed session looks like any other failure.
    fetchAuthStatus().then(auth => {
      if (auth.authEnabled && !auth.authenticated) signalAuthRequired();
    }).catch(() => {});
  }

  // A proxy can leave its downstream connection open after the API exits.
  function resetTimeout() {
    clearTimeout(timer);
    timer = window.setTimeout(retry, 25_000);
  }
  source.onopen = () => setChange("open");
  source.addEventListener("heartbeat", resetTimeout);
  source.onmessage = () => {
    resetTimeout();
    setChange("change");
  };
  source.onerror = retry;
  resetTimeout();
}

// Day view can show several conversation panes. Share one connection across the tab.
export function useTimelineChanges() {
  onMount(() => {
    if (++users === 1) {
      connect();
      document.addEventListener("visibilitychange", connect);
    }
    onCleanup(() => {
      if (--users) return;
      document.removeEventListener("visibilitychange", connect);
      disconnect();
    });
  });
  return change;
}
