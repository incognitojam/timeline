import type { Database } from "bun:sqlite";
import { getAppStateDb, getSyncState } from "../../db/app-state";
import { conversationTypeClause } from "../../db/conversation-types";
import { openReadonlyTimelineDb } from "../../db/readonly";
import { getDb } from "../../db/schema";
import { runLocalWork } from "../../jobs/local-work";
import { ChannelUnavailableError, decrementSnowflake, type DiscordClient, MESSAGE_PAGE_SIZE, snowflakeToDate } from "./client";
import { type FastPass, isFullSyncRunning } from "./fast-pass";
import { tombstoneDiscordMessage } from "./message-reconciliation";
import { DiscordRequestStoppedError } from "./request-hold";
import { type DiscordApiSyncState, isForbiddenChannelCached } from "./sync";
import { prepareRefetch, TIERS } from "./tier-rescan";

const RECENT_DM_MS = 20 * 60_000;
const MAX_AGE_MS = TIERS[TIERS.length - 1].durationMs;

export const recheckRecentDMs: NonNullable<FastPass["recheck"]> = async (client, listed, account, options, result) => {
  const since = Date.now() - RECENT_DM_MS;
  const active = listed.filter(({ channel }) => channel.last_message_id && snowflakeToDate(channel.last_message_id).getTime() > since);
  if (!active.length) return;

  const appDb = getAppStateDb();
  const state = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
  if (state?.userId !== account) throw new Error("Discord sync state changed during the pass");
  using reader = openReadonlyTimelineDb();
  const pending: Array<(writer: Database) => number> = [];
  const fullSync = new DiscordRequestStoppedError("A full Discord sync started");
  let failure: unknown;
  let forbidden = false;
  client.requestGuard = {
    beforeRequest() {
      if (isFullSyncRunning(appDb)) throw fullSync;
      if (forbidden) throw new ChannelUnavailableError();
    },
    onForbidden() { forbidden = true; },
  };

  // A failed lookup leaves the other changes on the page usable. Any failure
  // ends the recheck there, so an outage costs only one series of retries.
  async function lookup<T>(request: () => Promise<T>) {
    if (forbidden || failure) return;
    try {
      return await request();
    } catch (error) {
      if (error === fullSync || options.signal?.aborted) throw error;
      failure = error;
    }
  }

  for (const { channel } of active) {
    if (isForbiddenChannelCached(state, channel.id, Date.now())) continue;
    forbidden = false;
    try {
      const apply = await readRecentDM(reader, client, account, channel.id, lookup);
      if (isFullSyncRunning(appDb)) throw fullSync;
      if (apply) pending.push(apply);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      // The full sync will have seen newer versions by the time it frees the gate.
      if (error === fullSync) return;
      failure = error;
    }
    if (failure) break;
  }

  if (pending.length) {
    await runLocalWork(options.localWork, options.signal, () => {
      if (getSyncState<DiscordApiSyncState>(appDb, "discord-api")?.userId !== account) return;
      using writer = getDb();
      for (const apply of pending) {
        try {
          result.eventsUpdated += writer.transaction(apply).immediate(writer);
        } catch (error) {
          console.warn(`[discord] DM update failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (result.eventsUpdated) {
        delete result.skipped;
        delete result.metadata?.skipReason;
      }
    });
  }
  if (failure instanceof DiscordRequestStoppedError) throw failure;
  if (failure) console.warn(`[discord] DM recheck failed: ${failure instanceof Error ? failure.message : String(failure)}`);
};

async function readRecentDM(
  db: Database, client: DiscordClient, account: string, channelId: string,
  lookup: <T>(request: () => Promise<T>) => Promise<T | undefined>,
) {
  const since = Date.now() - MAX_AGE_MS;
  const recent = db.query<{ source_id: string }, [string, string]>(`
    SELECT source_id FROM events
    WHERE source = 'discord' AND source_account = ? AND conversation_id = ? AND ${conversationTypeClause()}
      AND source_deleted_observed_at IS NULL AND source_id IS NOT NULL
    ORDER BY timestamp DESC, id DESC LIMIT 50`).all(account, channelId)
    .filter(row => snowflakeToDate(row.source_id).getTime() >= since);
  const oldest = recent.at(-1);
  if (!oldest) return;

  const after = decrementSnowflake(oldest.source_id);
  for await (const page of client.fetchMessages(channelId, after)) {
    // A nonempty page proves history access. A short page covers everything
    // after the lower bound, a full page only the span it actually returned.
    const first = page[0];
    const last = page.at(-1);
    if (!first || !last) return;
    const full = page.length === MESSAGE_PAGE_SIZE;
    const observed = new Set(page.map(m => m.id));
    const deleted: string[] = [];
    for (const { source_id: id } of recent) {
      if (observed.has(id) || BigInt(id) <= BigInt(after)) continue;
      if (full && (BigInt(id) < BigInt(first.id) || BigInt(id) > BigInt(last.id))) continue;
      const presence = await lookup(() => client.checkMessagePresence(channelId, id));
      if (presence?.kind === "found") page.push(presence.message);
      if (presence?.kind === "missing") deleted.push(id);
    }

    const updates: Array<(writer: Database, at: string) => boolean> = [];
    for (const msg of page) {
      if (snowflakeToDate(msg.id).getTime() < since) continue;
      const update = await prepareRefetch(db, account, msg, () =>
        lookup(() => client.fetchAllReactionUsers(channelId, msg.id, msg.reactions)));
      if (update?.changed) updates.push(update.apply);
    }
    if (updates.length + deleted.length === 0) return;
    return (writer: Database) => {
      const at = new Date().toISOString();
      let count = 0;
      for (const apply of updates) if (apply(writer, at)) count++;
      for (const id of deleted) if (tombstoneDiscordMessage(writer, id, account, at)) count++;
      return count;
    };
  }
}
