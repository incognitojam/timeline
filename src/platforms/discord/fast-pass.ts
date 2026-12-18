/**
 * Discord fast passes: short syncs run every couple of minutes on a claim loop
 * of their own (see scheduler/worker.ts), so new messages arrive between full
 * Discord syncs. A pass lists its channels, then fetches only the ones whose
 * `last_message_id` moved past their cursor. The DM pass (dm-pass.ts) lists
 * DMs, the server pass (server-pass.ts) the channels of servers set to
 * `frequent`. The full sync keeps doing everything else.
 *
 * The passes and the full sync share `discord-api` state. A pass reads it
 * again, fetches and stores only while holding the worker's local-work gate,
 * which a full sync, like every serial job, holds for its whole run, so the
 * two never run against that state at the same time. It saves only the
 * cursors it changed, merged into the latest state (saveChannelProgress).
 * Separately, and only to save a listing while one runs, it skips its tick
 * while a full Discord sync job is running.
 */

import type { Database } from "bun:sqlite";
import { deleteSyncState, getAppStateDb, getSyncState, setSyncState } from "../../db/app-state";
import { getDb, initDb } from "../../db/schema";
import { runLocalWork } from "../../jobs/local-work";
import { listJobs } from "../../jobs/store";
import type { SyncOptions, SyncResult } from "../../sync/types";
import { type DiscordChannel, DiscordClient, discordRequestHold, MESSAGE_PAGE_SIZE } from "./client";
import type { ChannelContext } from "./event-converter";
import { createMessageStore, finishMessageStore, type MessageStore } from "./message-store";
import { type DiscordApiSyncState, discordSyncSource, hasNoNewMessages, isForbiddenChannelCached } from "./sync";

const MAX_BACKOFF_MS = 30 * 60_000;

/**
 * Most pages of 100 messages fetched per channel in one pass. A channel with
 * more waits for the next pass, which continues from its cursor.
 */
const MAX_PAGES_PER_CHANNEL = 10;

export interface ListedChannel {
  channel: DiscordChannel;
  /** What its messages are stored under. */
  context: ChannelContext;
}

export interface FastPass {
  /** The sync source, which also names the sync_state row holding its back-off. */
  source: string;
  /** Skip reason for a pass that found nothing new. */
  quietReason: string;
  /** The channels to check, listed after the account check. */
  list(client: DiscordClient, state: DiscordApiSyncState): Promise<ListedChannel[]>;
  /** Records anything else about the fetched channels, saved with their cursors. */
  update?(latest: DiscordApiSyncState, channelIds: string[]): void;
}

interface Backoff {
  failures: number;
  retryAt: string;
}

// The account behind DISCORD_TOKEN, checked once per token. The token comes
// from the environment, so it changes only with a restart.
let verified: { token: string; userId: string } | null = null;

export async function runFastPass(pass: FastPass, options: SyncOptions): Promise<SyncResult> {
  const startTime = Date.now();
  const result = (fields: Partial<SyncResult> = {}): SyncResult => ({
    source: pass.source,
    success: true,
    eventsAdded: 0,
    eventsUpdated: 0,
    durationMs: Date.now() - startTime,
    ...fields,
  });
  const skipped = (skipReason: string, detail: Record<string, unknown> = {}) =>
    result({ skipped: true, metadata: { ...detail, skipReason } });

  const appDb = getAppStateDb();
  const token = process.env.DISCORD_TOKEN;
  if (!token) return result({ success: false, error: "DISCORD_TOKEN environment variable not set" });
  if (!options.intervalMs) {
    return result({ success: false, error: `${pass.source} needs the schedule interval (SyncOptions.intervalMs)` });
  }

  const rejection = discordRequestHold.rejection;
  if (rejection) return result({ success: false, error: rejection.message });
  if (isFullSyncRunning(appDb)) return skipped("A full Discord sync is running");
  const backoff = getSyncState<Backoff>(appDb, pass.source);
  if (backoff && Date.parse(backoff.retryAt) > Date.now()) {
    return skipped("Backing off after a failed or rate-limited pass", { retryAt: backoff.retryAt });
  }
  const listedState = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
  if (!listedState?.userId) return skipped("Waiting for the first full Discord sync");

  const client = new DiscordClient(token, options.signal);
  // Set once messages start being stored, so a failed pass still reports them.
  let store: MessageStore | undefined;
  let outcome: SyncResult;
  try {
    await verifyDiscordAccount(client, token, listedState);
    const listed = await pass.list(client, listedState);
    const moved = (state: DiscordApiSyncState) =>
      listed.filter(({ channel }) =>
        !hasNoNewMessages(state, channel.id, channel.last_message_id) &&
        !isForbiddenChannelCached(state, channel.id, Date.now())
      );
    if (moved(listedState).length === 0) {
      outcome = skipped(pass.quietReason);
    } else {
      outcome = await runLocalWork(options.localWork, options.signal, async () => {
        // Read again: a full sync may have run since the listing.
        const state = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
        if (state?.userId !== listedState.userId) throw new Error("Discord sync state changed during the pass");
        const db = getDb();
        initDb(db);
        store = createMessageStore({
          db,
          client,
          userId: state.userId,
          importBatch: `discord-api-${state.userId}-${Date.now()}`,
          state,
          signal: options.signal,
          verbose: options.verbose,
        });
        const channels = moved(state);
        await storeChannels(client, db, store, state, channels, appDb, pass, options.signal);
        if (store.totals.added + store.totals.edited + store.totals.tombstonesCleared === 0) {
          return skipped(pass.quietReason);
        }
        return result({
          ...storedCounts(store),
          metadata: {
            channelsFetched: channels.length,
            attachmentsStored: store.totals.attachments.stored,
            attachmentsFailed: store.totals.attachments.failed,
          },
        });
      });
    }
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === "AbortError";
    outcome = result({
      ...storedCounts(store),
      ...(aborted
        ? { metadata: { cancelled: true } }
        : { success: false, error: error instanceof Error ? error.message : String(error) }),
    });
  }

  // A pass that saw a 429 backs off even if it was cancelled.
  const http = client.getStats();
  if (!outcome.success || http.rateLimit429Count > 0) {
    const failures = (backoff?.failures ?? 0) + 1;
    const delayMs = Math.min(options.intervalMs * 2 ** failures, MAX_BACKOFF_MS);
    setSyncState(appDb, pass.source, { failures, retryAt: new Date(Date.now() + delayMs).toISOString() });
  } else if (backoff && !outcome.metadata?.cancelled) {
    // A cancelled pass proves nothing, so it keeps the back-off count.
    deleteSyncState(appDb, pass.source);
  }
  return {
    ...outcome,
    metadata: { ...outcome.metadata, requests: http.totalRequests, rateLimit429Count: http.rateLimit429Count },
  };
}

async function storeChannels(
  client: DiscordClient,
  db: Database,
  store: MessageStore,
  state: DiscordApiSyncState,
  channels: ListedChannel[],
  appDb: Database,
  pass: FastPass,
  signal: AbortSignal | undefined,
): Promise<void> {
  const forbidden: Record<string, string> = {};
  const onForbidden = (channelId: string) => {
    forbidden[channelId] = new Date().toISOString();
  };
  try {
    for (const { channel, context } of channels) {
      let pages = 0;
      for await (const batch of client.fetchMessages(channel.id, state.channelCursors[channel.id], { onForbidden })) {
        await checkPage(client, channel.id, state.channelCursors[channel.id], batch, `${pass.source}: Discord paged channel`);
        await store.storeBatch(batch, context);
        // storeBatch can finish after an abort; a cancelled pass must not report success.
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        pages++;
        // A short page is the last one; stopping saves the empty page after it.
        if (batch.length < MESSAGE_PAGE_SIZE || pages >= MAX_PAGES_PER_CHANNEL) break;
      }
      // Nothing after the cursor in a DM although the listing says otherwise:
      // the newest message was deleted. No message lies between the two (a
      // later one would have a higher id and been returned), so move the
      // cursor up to the listed id rather than fetch this DM on every pass. A
      // server channel also answers [] when read history is denied, so its
      // cursor stays put rather than skip messages that access would reveal.
      if (pages === 0 && !channel.guild_id && !forbidden[channel.id] && channel.last_message_id) {
        state.channelCursors[channel.id] = channel.last_message_id;
      }
    }
  } finally {
    // Cursors moved only as far as storeBatch stored, also when a fetch failed.
    const ids = channels.map(({ channel }) => channel.id);
    finishMessageStore(db, store, () =>
      saveChannelProgress(appDb, state, ids, forbidden, pass.update && ((latest) => pass.update?.(latest, ids)))
    );
  }
}

/**
 * Throw unless the token belongs to the account the saved state is for. The
 * token is checked once (one request), then remembered.
 */
export async function verifyDiscordAccount(client: DiscordClient, token: string, state: DiscordApiSyncState): Promise<void> {
  if (verified?.token !== token) {
    const user = await client.getCurrentUser();
    if (!user) throw new Error("Failed to get current Discord user - check token");
    verified = { token, userId: user.id };
  }
  if (verified.userId !== state.userId) {
    throw new Error(`Discord account changed: cached ${state.username} (${state.userId}); the full sync reports the details`);
  }
}

/**
 * Throw, before anything in the page is stored, unless Discord answered
 * `after=` as the paging relies on: only messages after the cursor, newest
 * first, and the ones right after the cursor rather than the newest ones. The
 * last needs one extra request for each full page.
 */
export async function checkPage(
  client: DiscordClient,
  channelId: string,
  after: string | undefined,
  page: { id: string }[],
  /** Starts the error, before the channel id. */
  subject: string,
) {
  const fail = (problem: string): never => {
    throw new Error(`${subject} ${channelId} after ${after ?? 0} out of order: ${problem}`);
  };
  const floor = BigInt(after ?? 0);
  page.forEach(({ id }, i) => {
    if (BigInt(id) <= floor) fail(`expected only ids after ${after ?? 0}, saw ${id}`);
    // fetchMessages reversed the page, so the one before this was sent after it.
    const sentAfter = page[i - 1]?.id;
    if (sentAfter && BigInt(id) <= BigInt(sentAfter)) fail(`expected newest first, saw ${id} before ${sentAfter}`);
  });
  const oldest = page[0];
  if (oldest && page.length === MESSAGE_PAGE_SIZE) {
    const before = await client.fetchMessageIdBefore(channelId, oldest.id);
    if (before && BigInt(before) > floor) {
      fail(`expected the oldest messages after ${after ?? 0} first, saw a page starting at ${oldest.id} with ${before} skipped`);
    }
  }
}

/**
 * Write only what a pass changed into the latest `discord-api` state, in one
 * transaction: each fetched channel's cursor (never moved back), channels that
 * answered 403, and whatever `update` adds. Anything else in the state stays
 * as the full sync last saved it, even if another process saved it meanwhile.
 */
export function saveChannelProgress(
  appDb: Database,
  ours: DiscordApiSyncState,
  channelIds: string[],
  forbidden: Record<string, string>,
  update?: (latest: DiscordApiSyncState) => void,
): void {
  appDb.transaction(() => {
    const latest = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
    if (latest?.userId !== ours.userId) throw new Error("Discord sync state changed during the pass");
    for (const id of channelIds) {
      const cursor = ours.channelCursors[id];
      const existing = latest.channelCursors[id];
      if (cursor && (!existing || BigInt(cursor) > BigInt(existing))) latest.channelCursors[id] = cursor;
    }
    update?.(latest);
    if (Object.keys(forbidden).length > 0) latest.forbiddenChannelIds = { ...latest.forbiddenChannelIds, ...forbidden };
    setSyncState(appDb, "discord-api", latest);
  }).immediate();
}

function storedCounts(store: MessageStore | undefined): Pick<SyncResult, "eventsAdded" | "eventsUpdated"> {
  return {
    eventsAdded: store?.totals.added ?? 0,
    eventsUpdated: store ? store.totals.edited + store.totals.tombstonesCleared : 0,
  };
}

function isFullSyncRunning(appDb: Database): boolean {
  // A conversation refresh is a `discord` job too, with its target in the payload.
  return listJobs({ kind: "sync", source: discordSyncSource.name, status: "running" }, appDb)
    .some((job) => job.payload.refresh === undefined);
}
