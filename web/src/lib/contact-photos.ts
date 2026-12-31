import { createStore } from "solid-js/store";

// Browsers can reuse an image already displayed in this document even with
// Cache-Control: no-store. A membership edit can change which account wins.
const [revisions, setRevision] = createStore<Record<string, number | undefined>>({});

export function refreshContactPhoto(id: number) {
  setRevision(`/api/contacts/${id}/photo`, version => (version ?? 0) + 1);
}

export function avatarSrc(url: string | null | undefined) {
  const version = url?.startsWith("/api/contacts/") && revisions[url];
  return version ? `${url}?v=${version}` : url;
}

/** Undefined for a photo on another website, which opening a day mustn't contact. */
export function storedPhoto(url: string | null | undefined) {
  if (!url) return;
  const stored = url.startsWith("data:image/") || (URL.canParse(url, location.href) && new URL(url, location.href).origin === location.origin);
  return stored ? url : undefined;
}
