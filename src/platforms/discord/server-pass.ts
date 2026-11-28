/**
 * Discord server pass: a fast pass (fast-pass.ts) over servers set to
 * `frequent`. One channel listing per such server, then only the channels with
 * new messages are fetched. It follows only channels the full sync already
 * collects (those with a cursor), so new channels, threads, reaction rescans
 * and every other server stay with the full sync.
 */

import { getAppStateDb } from "../../db/app-state";
import { getSyncSourceRow, parseSyncSourceSettings } from "../../sync/config";
import type { SyncSource } from "../../sync/types";
import { CHANNEL_TYPE } from "./client";
import { type ListedChannel, runFastPass } from "./fast-pass";
import { discordSyncSource, parseGuildConfigs } from "./sync";

function frequentGuilds() {
  const row = getSyncSourceRow(discordSyncSource.name, getAppStateDb());
  return Object.entries(parseGuildConfigs(row ? parseSyncSourceSettings(row) : undefined))
    .filter(([, guild]) => guild.sync === "frequent");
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
      async list(client, state) {
        const listed: ListedChannel[] = [];
        for (const [guildId, guild] of frequentGuilds()) {
          // A server that can't be listed (left, or gone) answers [] and is skipped.
          const channels = await client.fetchGuildChannels(guildId);
          const categories = new Map(
            channels.filter((ch) => ch.type === CHANNEL_TYPE.GUILD_CATEGORY).map((ch) => [ch.id, ch.name]),
          );
          // As the full sync stores them: no category for a server with a channel list.
          const listedOnly = guild.channels?.length ? new Set(guild.channels) : null;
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
                guildName: state.guildMetaAt?.[guildId]?.name ?? guild.name ?? guildId,
                category: listedOnly ? "" : (channel.parent_id && categories.get(channel.parent_id)) || "",
              },
            });
          }
        }
        return listed;
      },
    }, options),
};
