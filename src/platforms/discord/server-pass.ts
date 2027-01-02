/**
 * Discord server pass: a fast pass (fast-pass.ts) over servers set to
 * `frequent`. One channel listing per such server, then only the channels with
 * new messages are fetched. Save those and busy threads before searching
 * a rotating set of parents for new and revived threads.
 */

import { getAppStateDb, getSyncState } from "../../db/app-state";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";
import { runLocalWork } from "../../jobs/local-work";
import type { SyncOptions, SyncSource } from "../../sync/types";
import { CHANNEL_TYPE, type DiscordChannel, type DiscordClient, isThreadType, snowflakeToDate } from "./client";
import { isFullSyncRunning, type ListedChannel, runFastPass, saveChannelProgress } from "./fast-pass";
import {
  type DiscordApiSyncState, discordSyncSource, type GuildConfig, hasNoNewMessages, isForbiddenChannelCached,
  isForbiddenThreadSearchParentCached, markForbiddenThreadSearchParent, parseGuildConfigs, rememberKnownGuildThread,
} from "./sync";

const BUSY_THREAD_MS = 30 * 60_000;
const RECENT_PARENT_MS = 14 * 24 * 60 * 60_000;
const MAX_THREADS_PER_PASS = 6;
const SEARCH_BUDGET = 4;
// Discord limits searches in ways its headers don't show. A failure while
// searching, or storing what a search found, backs the whole pass off once;
// pausing searches stops it delaying channels again and again.
const SEARCH_PAUSE_MS = 30 * 60_000;

interface Parent {
  id: string;
  guildId: string;
  guildName: string;
  category: string;
  guild: GuildConfig;
}

// Keep the rotation out of sync state so a quiet pass needs no writes.
const searched = new Map<string, number>();
let sequence = 0;
// Each found thread's cursor and newest message when it was last fetched. If
// that message was deleted, the cursor never reaches it: don't fetch again.
const fetched = new Map<string, string>();
let searchesPausedUntil = 0;

export function resetThreadSearchesForTests() {
  searched.clear();
  fetched.clear();
  searchesPausedUntil = 0;
}

function selectParents(parents: Parent[], recent: Set<string>) {
  parents.sort((a, b) => (searched.get(a.id) ?? 0) - (searched.get(b.id) ?? 0));
  const active = parents.filter(p => recent.has(p.id));
  const other = parents.filter(p => !recent.has(p.id));
  const reserved = SEARCH_BUDGET - 1;
  return [...active.slice(0, reserved), ...other, ...active.slice(reserved)].slice(0, SEARCH_BUDGET);
}

function searchable(channel: DiscordChannel, state: DiscordApiSyncState, now: number) {
  return (channel.type === CHANNEL_TYPE.GUILD_TEXT || channel.type === CHANNEL_TYPE.GUILD_FORUM) &&
    !isForbiddenChannelCached(state, channel.id, now) && !isForbiddenThreadSearchParentCached(state, channel.id, now);
}

function frequentGuilds() {
  const row = getSyncSourceRow(discordSyncSource.name, getAppStateDb());
  return Object.entries(parseGuildConfigs(row ? parseSyncSourceSettings(row) : undefined))
    .filter(([, guild]) => guild.sync === "frequent");
}

interface RecentThread {
  id: string;
  at: number;
  parent: string;
  guildId: string;
  guildName: string;
  category: string;
}

// Guild listings omit threads. Only probe known threads with a listed parent.
function* recentThreads(
  state: DiscordApiSyncState,
  guildId: string,
  guild: GuildConfig,
  parents: Map<string, DiscordChannel>,
  now: number,
  recent: Set<string>,
) {
  for (const id of state.knownGuildThreadIds?.[guildId] ?? []) {
    const cursor = state.channelCursors[id];
    if (!cursor || (guild.channels?.length && !guild.channels.includes(id))) continue;
    const at = snowflakeToDate(cursor).getTime();
    const parent = parents.get(state.threadParents?.[id] ?? "");
    if (!parent || guild.exclude_channels?.includes(parent.id) || guild.exclude_channels?.includes(id)) continue;
    if (isForbiddenChannelCached(state, parent.id, now) || isForbiddenChannelCached(state, id, now)) continue;
    if (now - at < RECENT_PARENT_MS) recent.add(parent.id);
    if (now - at < BUSY_THREAD_MS) yield { id, at, parent };
  }
}

async function listThreads(client: DiscordClient, threads: RecentThread[], onForbidden: (id: string) => void) {
  const listed: ListedChannel[] = [];
  threads.sort((a, b) => b.at - a.at);
  for (const { id, parent, guildId, guildName, category } of threads.slice(0, MAX_THREADS_PER_PASS)) {
    const channel = await client.getChannel(id, { onForbidden });
    if (!channel || channel.id !== id || !isThreadType(channel.type) || !channel.last_message_id) continue;
    if (channel.guild_id !== guildId || channel.parent_id !== parent) continue;
    listed.push({ channel, context: { id, type: channel.type, name: channel.name, guildId, guildName, category } });
  }
  return listed;
}

async function* searchParents(
  client: DiscordClient,
  parents: Parent[],
  listed: ListedChannel[],
  state: DiscordApiSyncState,
  options: SyncOptions,
) {
  const appDb = getAppStateDb();
  if (!parents.length || Date.now() < searchesPausedUntil) return;
  const latest = getSyncState<DiscordApiSyncState>(appDb, "discord-api");
  if (latest?.userId !== state.userId) throw new Error("Discord sync state changed during the pass");
  const checked = new Set(listed.filter(({ channel }) =>
    !hasNoNewMessages(state, channel.id, channel.last_message_id)).map(({ channel }) => channel.id));
  const fetchKey = ({ id, last_message_id }: Pick<DiscordChannel, "id" | "last_message_id">) =>
    `${latest.channelCursors[id]} ${last_message_id}`;
  let finished = false;
  try {
    for (const { id, guildId, guildName, category, guild } of parents) {
      if (isFullSyncRunning(appDb)) break;
      if (isForbiddenChannelCached(latest, id, Date.now()) || isForbiddenThreadSearchParentCached(latest, id, Date.now())) continue;
      searched.set(id, ++sequence);
      let forbidden = false;
      for await (const batch of client.searchThreads(id, false, {
        newestPageOnly: true,
        onForbidden: () => { forbidden = true; },
      })) {
        const found: ListedChannel[] = [];
        for (const thread of batch) {
          if (thread.parent_id !== id || (thread.guild_id && thread.guild_id !== guildId)) continue;
          if (!isThreadType(thread.type) || !thread.last_message_id || checked.has(thread.id)) continue;
          if (guild.exclude_channels?.includes(thread.id) || isForbiddenChannelCached(latest, thread.id, Date.now())) continue;
          if (fetched.get(thread.id) === fetchKey(thread)) continue;
          checked.add(thread.id);
          found.push({
            discovered: true,
            channel: { ...thread, guild_id: guildId },
            context: { id: thread.id, name: thread.name, type: thread.type, guildId, guildName, category },
          });
        }
        yield found;
        for (const { channel } of found) fetched.set(channel.id, fetchKey(channel));
      }
      if (forbidden) {
        await runLocalWork(options.localWork, options.signal, async () => {
          saveChannelProgress(appDb, state, [], {}, saved => markForbiddenThreadSearchParent(saved, id, Date.now()));
        });
      }
    }
    finished = true;
  } finally {
    // Also runs when storing a yielded batch throws, which ends this generator.
    if (!finished && !options.signal?.aborted) searchesPausedUntil = Date.now() + SEARCH_PAUSE_MS;
  }
}

export const discordServersSyncSource: SyncSource = {
  name: "discord-servers",
  description: "Sync new messages in Discord servers set to Frequent between full Discord syncs",
  enabled: true,
  defaultInterval: "2m",

  async canSync() {
    return (await discordSyncSource.canSync()) ??
      (frequentGuilds().length === 0 ? "No Discord servers are set to Frequent" : null);
  },

  sync: (options) =>
    runFastPass({
      source: "discord-servers",
      quietReason: "No new server messages",
      async *list(client, state, onForbidden) {
        const listed: ListedChannel[] = [];
        const now = Date.now();
        const candidates: Parent[] = [];
        const recent = new Set<string>();
        const threads: RecentThread[] = [];
        for (const [guildId, guild] of frequentGuilds()) {
          // A server that can't be listed (left, or gone) answers [] and is skipped.
          const channels = await client.fetchGuildChannels(guildId);
          const categories = new Map(
            channels.filter((ch) => ch.type === CHANNEL_TYPE.GUILD_CATEGORY).map((ch) => [ch.id, ch.name]),
          );
          // As the full sync stores them: no category for a server with a channel list.
          const listedOnly = guild.channels?.length ? new Set(guild.channels) : null;
          // The first full sync finds a server's existing threads.
          const discover = !listedOnly && !guild.skip_discovery && state.threadsDiscoveredGuilds.includes(guildId);
          const guildName = state.guildMetaAt?.[guildId]?.name ?? guild.name ?? guildId;
          const categoryOf = (channel: DiscordChannel) =>
            listedOnly ? "" : (channel.parent_id && categories.get(channel.parent_id)) || "";
          for (const channel of channels) {
            if (guild.exclude_channels?.includes(channel.id)) continue;
            if (discover && searchable(channel, state, now)) {
              candidates.push({ id: channel.id, guildId, guildName, category: categoryOf(channel), guild });
            }
            // Only collected channels whose listing shows their newest message.
            if (!state.channelCursors[channel.id] || !channel.last_message_id) continue;
            if (listedOnly && !listedOnly.has(channel.id)) continue;
            listed.push({
              channel,
              context: {
                id: channel.id,
                type: channel.type,
                name: channel.name || channel.id,
                guildId,
                guildName,
                category: categoryOf(channel),
              },
            });
          }

          if (!guild.skip_discovery) {
            const parents = new Map(channels.map((ch) => [ch.id, ch]));
            for (const { id, at, parent } of recentThreads(state, guildId, guild, parents, now, recent)) {
              threads.push({ id, at, parent: parent.id, guildId, guildName, category: categoryOf(parent) });
            }
          }
        }
        listed.push(...await listThreads(client, threads, onForbidden));
        yield listed;

        yield* searchParents(client, selectParents(candidates, recent), listed, state, options);
      },
      update(latest, channels) {
        for (const { channel, discovered } of channels) {
          // Without a cursor, none of its messages were stored.
          if (discovered && latest.channelCursors[channel.id]) rememberKnownGuildThread(latest, channel.guild_id, channel.id, channel.parent_id ?? undefined);
        }
      },
    }, options),
};
