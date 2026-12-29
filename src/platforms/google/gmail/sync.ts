import { z } from "zod";
import { getAppStateDb, getSyncState, setSyncState } from "../../../db/app-state";
import type { SyncSource } from "../../../sync/types";
import { accessGmail, gmailGrant, gmailRoot, gmailRetry } from "./auth";
import { firstDay, parseThread, readCache, threadRef, type CachedThread, type PreviewCache } from "./preview";
import { gmailText } from "./text";
import { GMAIL_SEARCH_LIMIT } from "./shared/search";
import { gmailCache, GMAIL_THREADS } from "./shared/preview";

export class GmailError extends Error {}
class TemporaryGmailError extends GmailError {}
export const GMAIL_BATCH_SIZE = 3;

export async function read(path: string, params: Record<string, string>, grant: Awaited<ReturnType<typeof accessGmail>>, signal?: AbortSignal, onResponse?: (response: Response) => void) {
  const response = await fetch(gmailRoot + path + "?" + new URLSearchParams(params), {
    headers: { Authorization: "Bearer " + grant.access_token }, redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
  onResponse?.(response);
  if (path === "messages" && response.status === 204) return { messages: [] };
  if (response.ok) return response.json();
  await response.body?.cancel();
  if (response.status === 404 && (path.startsWith("threads/") || path.startsWith("messages/"))) return null;
  const retry = response.headers.get("retry-after");
  if (retry) {
    const until = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
    if (Number.isFinite(until) && until > Date.now()) {
      const app = getAppStateDb();
      app.transaction(() => {
        if (gmailGrant()?.grant === grant.grant && until > (getSyncState<number>(app, gmailRetry) ?? 0)) setSyncState(app, gmailRetry, until);
      }).immediate();
    }
  }
  if (response.status === 401) throw new GmailError("Reconnect Gmail in Settings.");
  if (response.status === 403) throw new GmailError("Gmail refused access. Check the Gmail API, permissions and quota.");
  if (response.status === 429) throw new GmailError("Gmail rate limit reached. Try again later.");
  const Failure = response.status >= 500 ? TemporaryGmailError : GmailError;
  throw new Failure(`Gmail request failed (HTTP ${response.status}).`);
}

export type GmailCandidate = CachedThread & { messageId: string; threadId?: string };

export async function searchGrant(expectedGrant: string) {
  const until = getSyncState<number>(getAppStateDb(), gmailRetry);
  if (until && until > Date.now()) throw new TemporaryGmailError("Gmail rate limit reached. Try again later.");
  if (gmailGrant()?.grant !== expectedGrant) throw new GmailError("Gmail connection changed.");
  const grant = await accessGmail();
  if (grant.grant !== expectedGrant) throw new GmailError("Gmail connection changed.");
  return grant;
}

export async function readGmailBodies(candidates: GmailCandidate[], expectedGrant: string, signal: AbortSignal) {
  const grant = await searchGrant(expectedGrant).catch(error => {
    if (error instanceof TemporaryGmailError) return null;
    throw error;
  });
  if (!grant) return candidates.map(() => null);
  signal.throwIfAborted();
  return Promise.all(candidates.map(candidate => readGmailBody(candidate, grant, signal)));
}

async function readGmailBody(candidate: GmailCandidate, grant: Awaited<ReturnType<typeof accessGmail>>, signal: AbortSignal) {
  const raw = await read("messages/" + candidate.messageId, {
    format: "full", fields: "id,internalDate,labelIds,snippet,payload",
  }, grant, signal).catch(error => {
    // An unavailable body can fall back to the search excerpt. A change
    // to the message or permission to read it must still stop the request.
    if (error instanceof TemporaryGmailError || error instanceof TypeError || error?.name === "TimeoutError") return undefined;
    throw error;
  });
  if (raw === undefined) return null;
  if (raw === null) throw new GmailError("An email is no longer available. Request a new search.");
  const message = threadRef.extend({ payload: z.unknown() }).parse(raw);
  const current = parseThread({ id: candidate.id, messages: [raw] }, "", Date.now(), true);
  if (message.id !== candidate.messageId || JSON.stringify(current.messages) !== JSON.stringify(candidate.messages)) {
    throw new GmailError("The matching email changed. Request a new search.");
  }
  return gmailText(message.payload);
}

export async function searchGmail(query: string, expectedGrant: string, signal: AbortSignal) {
  const grant = await searchGrant(expectedGrant);
  const started = Date.now();
  const clock = performance.now();
  // Allow small skew if a proxy strips Date.
  let fetchedAt = started - 5000;
  const listing = z.object({
    messages: z.array(threadRef).max(GMAIL_SEARCH_LIMIT).default([]), nextPageToken: z.string().optional(),
  }).parse(await read("messages", {
    q: query, maxResults: String(GMAIL_SEARCH_LIMIT), fields: "messages(id),nextPageToken",
  }, grant, signal, response => {
    // Gmail dates the response to whole seconds. Subtract the round trip
    // to cover replies arriving while the listing was in flight.
    const serverTime = Date.parse(response.headers.get("date") ?? "");
    if (Number.isFinite(serverTime)) fetchedAt = serverTime - Math.max(Date.now() - started, Math.ceil(performance.now() - clock));
  }));
  const candidates: GmailCandidate[] = [];
  async function receipt(ref: z.infer<typeof threadRef>) {
    if (gmailGrant()?.grant !== expectedGrant) throw new GmailError("Gmail connection changed.");
    const raw = await read("messages/" + ref.id, {
      fields: "id,threadId,internalDate,labelIds,snippet,payload(headers(name,value))",
    }, grant, signal);
    if (raw === null) return;
    const metadata = threadRef.extend({ threadId: threadRef.shape.id.optional() }).parse(raw);
    if (metadata.id !== ref.id) throw new GmailError("Unexpected Gmail response.");
    // Each receipt stands alone, including automated mail outside the preview window.
    const item = parseThread({ id: crypto.randomUUID(), messages: [raw] }, "", Date.now(), true);
    if (item.messages.length) return { ...item, messageId: ref.id, threadId: metadata.threadId };
  }
  for (let i = 0; i < listing.messages.length; i += GMAIL_BATCH_SIZE) {
    const results = await Promise.all(listing.messages.slice(i, i + GMAIL_BATCH_SIZE).map(receipt));
    for (const item of results) if (item) candidates.push(item);
  }
  return { candidates, fetchedAt, more: !!listing.nextPageToken };
}

async function syncPreview(now: number, signal?: AbortSignal) {
  const app = getAppStateDb();
  const grant = await accessGmail().catch(() => { throw new GmailError("Could not refresh Gmail access. Check the connection in Settings."); });
  const since = firstDay(now);
  const listing = z.object({ threads: z.array(threadRef).max(GMAIL_THREADS).default([]) }).parse(await read("threads", {
    q: `in:sent after:${Date.parse(since) / 1000 - 1}`, maxResults: String(GMAIL_THREADS),
    fields: "threads(id,historyId)",
  }, grant, signal));
  // Listing just the small moving window also picks up removals after long
  // periods offline. Only changed threads need another fetch.
  const prior = readCache();
  const threads: CachedThread[] = [];
  for (const ref of listing.threads) {
    if (gmailGrant()?.grant !== grant.grant) throw new GmailError("Gmail connection changed.");
    const cached = prior?.account === grant.account && ref.historyId &&
      prior.threads.find(t => t.id === ref.id && t.historyId === ref.historyId);
    if (cached) {
      threads.push({ ...cached, messages: cached.messages.filter(m => m.time >= since) });
      continue;
    }
    const raw = await read("threads/" + ref.id, {
      fields: "id,historyId,messages(internalDate,labelIds,snippet,payload(headers(name,value)))",
    }, grant, signal);
    if (raw === null) continue;
    const item = parseThread(raw, since, now);
    if (item.id !== ref.id) throw new GmailError("Unexpected Gmail response.");
    threads.push(item);
  }
  const preview: PreviewCache = {
    account: grant.account, syncedAt: new Date(now).toISOString(),
    threads: threads.filter(t => t.messages.some(m => m.sent)),
  };
  signal?.throwIfAborted();
  app.transaction(() => {
    if (gmailGrant()?.grant !== grant.grant) throw new GmailError("Gmail connection changed.");
    setSyncState(app, gmailCache, preview);
  }).immediate();
  return preview.threads.length;
}

export const gmailSyncSource: SyncSource = {
  name: "gmail",
  description: "Preview recent Gmail conversations you’ve participated in",
  enabled: true,
  defaultInterval: "1h",
  authStatus: () => gmailGrant() ? "connected" : "not-configured",
  async canSync() { return gmailGrant() ? null : "Connect Gmail in Sync."; },
  async sync({ signal }) {
    const start = Date.now();
    const base = { source: "gmail", eventsAdded: 0, eventsUpdated: 0 };
    const until = getSyncState<number>(getAppStateDb(), gmailRetry);
    if (until && until > start) return { ...base, success: true, skipped: true, durationMs: 0, metadata: { skipReason: "Gmail rate limit" } };
    try {
      const threads = await syncPreview(start, signal);
      return { ...base, success: true, durationMs: Date.now() - start, metadata: { threads } };
    } catch (error) {
      // Network, validation and token errors can contain private data.
      return { ...base, success: false, durationMs: Date.now() - start,
        error: error instanceof GmailError ? error.message : "Gmail preview could not refresh. Try again later." };
    }
  },
};
