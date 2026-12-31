/**
 * Discord server pass: a fast pass (fast-pass.ts) over servers set to
 * `frequent`. One channel listing per such server, then only the channels with
 * new messages are fetched. It follows only channels the full sync already
 * collects, including a bounded set of recently active threads.
 */

import { getAppStateDb } from "../../db/app-state";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";
import type { SyncSource } from "../../sync/types";
import { CHANNEL_TYPE, type DiscordChannel, type DiscordClient, isThreadType, snowflakeToDate } from "./client";
import { type ListedChannel, runFastPass } from "./fast-pass";
import { type DiscordApiSyncState, discordSyncSource, type GuildConfig, isForbiddenChannelCached, parseGuildConfigs } from "./sync";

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
      async list(client, state, onForbidden) {
        const listed: ListedChannel[] = [];
        const now = Date.now();
        const tick = (time: number) => Math.floor(time / QUIET_THREAD_INTERVAL_MS);
        const windowMs = tick(now) === tick(now - (options.intervalMs ?? 0)) ? BUSY_THREAD_MS : THREAD_WINDOW_MS;
        const threads: RecentThread[] = [];
        for (const [guildId, guild] of frequentGuilds()) {
          // A server that can't be listed (left, or gone) answers [] and is skipped.
          const channels = await client.fetchGuildChannels(guildId);
          const categories = new Map(
            channels.filter((ch) => ch.type === CHANNEL_TYPE.GUILD_CATEGORY).map((ch) => [ch.id, ch.name]),
          );
          // As the full sync stores them: no category for a server with a channel list.
          const listedOnly = guild.channels?.length ? new Set(guild.channels) : null;
          const guildName = state.guildMetaAt?.[guildId]?.name ?? guild.name ?? guildId;
          const categoryOf = (channel: DiscordChannel) =>
            listedOnly ? "" : (channel.parent_id && categories.get(channel.parent_id)) || "";
          for (const channel of channels) {
            // Only collected channels whose listing shows their newest message.
            if (!state.channelCursors[channel.id] || !channel.last_message_id) continue;
            if (guild.exclude_channels?.includes(channel.id)) continue;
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
            for (const { id, at, parent } of recentThreads(state, guildId, guild, parents, now, windowMs)) {
              threads.push({ id, at, parent: parent.id, guildId, guildName, category: categoryOf(parent) });
            }
          }
        }
        listed.push(...await listThreads(client, threads, onForbidden));
        return listed;
      },
    }, options),
};
