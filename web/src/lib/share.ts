import { BROWSER_UPLOAD_LIMIT } from "@shared/inbox-upload";

type Share = File[] | "oversize" | null;

// Claim on startup, before authentication. Only the receiving document keeps
// the File handles while the user signs in. Never persist a statement.
let incoming: Promise<Share> | undefined;

export function startSharing() {
  if (!("serviceWorker" in navigator)) return;
  const url = new URL(location.href);
  if (url.pathname === "/sync" && url.searchParams.get("tab") === "share" && url.hash) {
    const key = url.hash.slice(1);
    url.hash = "";
    history.replaceState(history.state, "", url);
    incoming = receive(key).catch(() => null);
    window.addEventListener("pagehide", () => { incoming = undefined; }, { once: true });
  }
  void navigator.serviceWorker.register("/share/worker.js").catch(() => {
    console.warn("Timeline could not enable file sharing.");
  });
}

async function receive(key: string): Promise<Share> {
  const worker = (await navigator.serviceWorker.getRegistration("/share/"))?.active;
  if (!worker) return null;
  const { port1, port2 } = new MessageChannel();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      port1.close();
      resolve(null);
    }, 60000);
    port1.onmessage = event => {
      clearTimeout(timer);
      port1.close();
      const files: File[] | null = event.data;
      resolve(files && files.reduce((sum, file) => sum + file.size, 0) >= BROWSER_UPLOAD_LIMIT ? "oversize" : files);
    };
    worker.postMessage(key, [port2]);
  });
}

export function takeShare() {
  const result = incoming;
  incoming = undefined;
  return result ?? Promise.resolve(null);
}
