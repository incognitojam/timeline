/**
 * Discord fast passes: short syncs run every couple of minutes on a claim loop
 * of their own (see scheduler/worker.ts), so new messages arrive between full
 * Discord syncs. A pass lists its channels and fetches new messages where
 * `last_message_id` moved past the cursor. The DM pass (dm-pass.ts) lists
 * DMs, the server pass (server-pass.ts) the channels of servers set to
 * `frequent`. After saving new messages, the DM pass separately rechecks
 * active conversations. It compares read-only and takes the gate for changes.
 *
 * The passes and the full sync share `discord-api` state. A pass reads it
 * again and stores new messages while holding the worker's local-work gate,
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
import { appListing } from "./app-listing";
import { ChannelUnavailableError, checkPage, type DiscordChannel, DiscordClient, discordRequestHold, isThreadType, MESSAGE_PAGE_SIZE } from "./client";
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
  /** Listed by the Discord app, which can name a new thread before it has a cursor. */
  app?: boolean;
}

export interface FastPass {
  /** The sync source, which also names the sync_state row holding its back-off. */
  source: string;
  /** Skip reason for a pass that found nothing new. */
  quietReason: string;
  /** Whether this pass looks after a channel the Discord app lists. */
  watches(channel: DiscordChannel): boolean;
  /** The channels to check, listed after the account check. */
  list(client: DiscordClient, state: DiscordApiSyncState, onForbidden: (id: string) => void, app?: DiscordChannel[]): Promise<ListedChannel[]>;
  /** Optional second step, after all new-message cursors have been saved. */
  recheck?(client: DiscordClient, listed: ListedChannel[], account: string, options: SyncOptions, result: SyncResult): Promise<void>;
  /** Records anything else about the fetched channels, saved with their cursors. */
  update?(latest: DiscordApiSyncState, channels: ListedChannel[]): void;
}

// A deleted newest message can remain in the app long after history stops
// there. Try again every hour, in case Discord had refused or lost access.
const fetched = new Map<string, string>();
const fetchKey = (state: DiscordApiSyncState, channel: DiscordChannel) =>
  `${state.userId} ${state.channelCursors[channel.id]} ${channel.last_message_id} ${Math.floor(Date.now() / 3_600_000)}`;
// Start with the next conversation if a request repeatedly fails.
const failed = new Map<string, string>();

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
  let outcome: SyncResult | undefined;
  let listing: "app" | "api" = "api";
  try {
    await verifyDiscordAccount(client, token, listedState);
    const app = appListing(listedState, pass.watches);
    const forbidden: Record<string, string> = {};
    const listed = await pass.list(client, listedState, (id) => {
      forbidden[id] = new Date().toISOString();
    }, app.channels);
    if (app.channels && (!listed.length || listed.some(entry => entry.app))) listing = "app";
    // A listing from the app makes no request that would notice a cancelled pass.
    if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const quietReason = app.listing === "changed" ? "The Discord app changed. Timeline asked Discord instead." : pass.quietReason;
    const moved = (state: DiscordApiSyncState) =>
      listed.filter(({ channel, app }) =>
        (!app || fetched.get(channel.id) !== fetchKey(state, channel)) &&
        (app || !isThreadType(channel.type) || state.channelCursors[channel.id]) &&
        !hasNoNewMessages(state, channel.id, channel.last_message_id) &&
        !isForbiddenChannelCached(state, channel.id, Date.now())
      );
    if (moved(listedState).length + Object.keys(forbidden).length === 0) {
      outcome = skipped(quietReason);
    } else {
      outcome = await runLocalWork(options.localWork, options.signal, async () => {
        // Read again: a full sync may have run since the listing.
        const state = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
        if (state?.userId !== listedState.userId) throw new Error("Discord sync state changed during the pass");
        const channels = moved(state);
        if (!channels.length) {
          saveChannelProgress(appDb, state, [], forbidden);
          return skipped(quietReason);
        }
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
        await storeChannels(client, db, store, state, channels, appDb, pass, forbidden, options.signal);
        if (store.totals.added + store.totals.edited + store.totals.tombstonesCleared === 0) {
          return skipped(quietReason);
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
    if (pass.recheck && !options.signal?.aborted) {
      await pass.recheck(client, listed, listedState.userId, options, outcome);
      outcome.durationMs = Date.now() - startTime;
    }
  } catch (error) {
    const { eventsAdded, eventsUpdated } = outcome ?? storedCounts(store);
    const aborted = error instanceof DOMException && error.name === "AbortError";
    outcome = result({
      eventsAdded,
      eventsUpdated,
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
    metadata: {
      ...outcome.metadata,
      listing,
      requests: http.totalRequests,
      rateLimit429Count: http.rateLimit429Count,
    },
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
  forbidden: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const onForbidden = (channelId: string) => {
    forbidden[channelId] = new Date().toISOString();
  };
  const index = channels.findIndex(({ channel }) => channel.id === failed.get(pass.source));
  if (index >= 0) channels.push(...channels.splice(0, index + 1));
  try {
    for (const { channel, context, app } of channels) {
      failed.set(pass.source, channel.id);
      let pages = 0;
      let unavailable = false;
      for await (const batch of client.fetchMessages(channel.id, state.channelCursors[channel.id], { onForbidden })) {
        try {
          await checkPage(client, channel.id, state.channelCursors[channel.id], batch, `${pass.source}: Discord paged channel`);
        } catch (error) {
          if (isThreadType(channel.type) && error instanceof ChannelUnavailableError) {
            unavailable = true;
            break;
          }
          throw error;
        }
        await store.storeBatch(batch, context);
        // storeBatch can finish after an abort; a cancelled pass must not report success.
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        pages++;
        // A short page is the last one; stopping saves the empty page after it.
        if (batch.length < MESSAGE_PAGE_SIZE || pages >= MAX_PAGES_PER_CHANNEL) break;
      }
      failed.delete(pass.source);
      if (app) {
        if (!unavailable && !forbidden[channel.id] && pages < MAX_PAGES_PER_CHANNEL && !hasNoNewMessages(state, channel.id, channel.last_message_id)) {
          fetched.set(channel.id, fetchKey(state, channel));
        } else {
          fetched.delete(channel.id);
        }
      }
      // Nothing after the cursor in a DM although the API listing says otherwise:
      // the newest message was deleted. No message lies between the two (a
      // later one would have a higher id and been returned), so move the
      // cursor up to the listed id rather than fetch this DM on every pass. A
      // server channel also answers [] when read history is denied, so its
      // cursor stays put rather than skip messages that access would reveal.
      if (!app && pages === 0 && !channel.guild_id && !forbidden[channel.id] && channel.last_message_id) {
        state.channelCursors[channel.id] = channel.last_message_id;
      }
    }
  } finally {
    // Cursors moved only as far as storeBatch stored, also when a fetch failed.
    const ids = channels.map(({ channel }) => channel.id);
    finishMessageStore(db, store, () =>
      saveChannelProgress(appDb, state, ids, forbidden, pass.update && ((latest) => pass.update?.(latest, channels)))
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

export function isFullSyncRunning(appDb: Database): boolean {
  // A conversation refresh is a `discord` job too, with its target in the payload.
  return listJobs({ kind: "sync", source: discordSyncSource.name, status: "running" }, appDb)
    .some((job) => job.payload.refresh === undefined);
}
