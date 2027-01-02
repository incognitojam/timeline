/**
 * Discord server pass: a fast pass (fast-pass.ts) over servers set to
 * `frequent`. The app lists threads too, but may learn of a new message in one
 * late, so recent known threads are also checked with Discord.
 */

import { getAppStateDb } from "../../db/app-state";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";
import type { SyncSource } from "../../sync/types";
import { CHANNEL_TYPE, type DiscordChannel, type DiscordClient, isThreadType, snowflakeToDate } from "./client";
import { type ListedChannel, runFastPass } from "./fast-pass";
import {
  type DiscordApiSyncState, discordSyncSource, type GuildConfig, hasNoNewMessages, isForbiddenChannelCached, parseGuildConfigs,
  rememberKnownGuildThread,
} from "./sync";

// Threads with a message in the last half hour are checked on every pass, the
// rest of the last day's about every ten minutes.
const BUSY_THREAD_MS = 30 * 60_000;
const THREAD_WINDOW_MS = 24 * 60 * 60_000;
const QUIET_THREAD_INTERVAL_MS = 10 * 60_000;
const MAX_THREADS_PER_PASS = 6;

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
  windowMs: number,
) {
  for (const id of state.knownGuildThreadIds?.[guildId] ?? []) {
    const cursor = state.channelCursors[id];
    if (!cursor || (guild.channels?.length && !guild.channels.includes(id))) continue;
    const at = snowflakeToDate(cursor).getTime();
    if (now - at >= windowMs) continue;
    const parent = parents.get(state.threadParents?.[id] ?? "");
    if (!parent || guild.exclude_channels?.includes(parent.id) || guild.exclude_channels?.includes(id)) continue;
    if (isForbiddenChannelCached(state, parent.id, now) || isForbiddenChannelCached(state, id, now)) continue;
    yield { id, at, parent };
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

function threadParent(
  channel: DiscordChannel,
  parents: Map<string, DiscordChannel>,
  guild: GuildConfig,
  state: DiscordApiSyncState,
  now: number,
) {
  if (guild.skip_discovery || !channel.guild_id || !state.threadsDiscoveredGuilds.includes(channel.guild_id)) return;
  const parent = parents.get(channel.parent_id ?? "");
  if (!parent || guild.exclude_channels?.includes(parent.id) || isForbiddenChannelCached(state, parent.id, now)) return;
  return parent;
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

  sync: (options) => {
    const guilds = frequentGuilds();
    return runFastPass({
      source: "discord-servers",
      quietReason: "No new server messages",
      watches: (channel) => guilds.some(([guildId]) => guildId === channel.guild_id),
      async list(client, state, onForbidden, app) {
        const listed: ListedChannel[] = [];
        const now = Date.now();
        const tick = (time: number) => Math.floor(time / QUIET_THREAD_INTERVAL_MS);
        const windowMs = tick(now) === tick(now - (options.intervalMs ?? 0)) ? BUSY_THREAD_MS : THREAD_WINDOW_MS;
        const threads: RecentThread[] = [];
        for (const [guildId, guild] of guilds) {
          const local = app?.filter(ch => ch.guild_id === guildId);
          const ids = new Set(local?.map(ch => ch.id));
          // Without a thread's parent, its exclusions and category are unknown.
          const fromApp = !!local?.length && local.every(ch => !isThreadType(ch.type) || ids.has(ch.parent_id ?? ""));
          // A server that can't be listed (left, or gone) answers [] and is skipped.
          const channels = fromApp ? local : await client.fetchGuildChannels(guildId);
          const parents = new Map(channels.map((ch) => [ch.id, ch]));
          // As the full sync stores them: no category for a server with a channel list.
          const listedOnly = guild.channels?.length ? new Set(guild.channels) : null;
          const categoryOf = (channel: DiscordChannel) => {
            const category = channel.parent_id && parents.get(channel.parent_id);
            return !listedOnly && category && category.type === CHANNEL_TYPE.GUILD_CATEGORY ? category.name : "";
          };
          const guildName = state.guildMetaAt?.[guildId]?.name ?? guild.name ?? guildId;
          for (const channel of channels) {
            if (!channel.last_message_id || guild.exclude_channels?.includes(channel.id)) continue;
            if (listedOnly && !listedOnly.has(channel.id)) continue;
            const thread = isThreadType(channel.type);
            const place = thread ? threadParent(channel, parents, guild, state, now) : channel;
            if (!place || (!thread && !state.channelCursors[channel.id])) continue;
            listed.push({
              channel, app: fromApp,
              context: {
                id: channel.id, type: channel.type, name: channel.name || channel.id,
                guildId, guildName, category: categoryOf(place),
              },
            });
          }

          if (!guild.skip_discovery) {
            for (const { id, at, parent } of recentThreads(state, guildId, guild, parents, now, windowMs)) {
              // Already listed above with a newer message.
              const shown = listed.find(({ channel }) => channel.id === id)?.channel;
              if (shown && !hasNoNewMessages(state, id, shown.last_message_id)) continue;
              threads.push({ id, at, parent: parent.id, guildId, guildName, category: categoryOf(parent) });
            }
          }
        }
        listed.push(...await listThreads(client, threads, onForbidden));
        return listed;
      },
      update(latest, channels) {
        for (const { channel, app } of channels) {
          if (app && isThreadType(channel.type) && latest.channelCursors[channel.id]) {
            rememberKnownGuildThread(latest, channel.guild_id, channel.id, channel.parent_id ?? undefined);
          }
        }
      },
    }, options);
  },
};
