// Only a navigation to the share target enters this worker. A 303 keeps the
// multipart POST out of the import page's reload and back navigation.
const pending = new Map();

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.pathname !== "/share/" || request.mode !== "navigate") return;
  const destination = new URL("/sync?tab=share", url);
  if (request.method === "GET") {
    event.respondWith(Response.redirect(destination, 303));
    return;
  }
  if (request.method !== "POST" || request.headers.get("Origin") !== self.location.origin) {
    event.respondWith(new Response("Share refused. Update Chrome and share again from the Android share sheet.", { status: 403 }));
    return;
  }

  const key = crypto.randomUUID();
  const handoff = request.formData().then(data =>
    data.getAll("files").filter(file => file instanceof File && file.name)
  ).catch(() => null);
  // Keep the worker alive only until the new document takes the files.
  event.waitUntil(new Promise(resolve => {
    const discard = () => {
      clearTimeout(timer);
      pending.delete(key);
      resolve();
    };
    const timer = setTimeout(discard, 60000);
    pending.set(key, async port => {
      pending.delete(key);
      try {
        port.postMessage(await handoff);
      } finally {
        discard();
      }
    });
  }));
  destination.hash = key;
  event.respondWith(Response.redirect(destination, 303));
});

self.addEventListener("message", event => {
  if (event.origin !== self.location.origin || !event.ports.length) return;
  const take = pending.get(event.data);
  if (take) take(event.ports[0]);
  else event.ports[0].postMessage(null);
});
