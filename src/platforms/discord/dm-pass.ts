/**
 * Discord DM pass: a fast pass (fast-pass.ts) over DMs and group DMs. One DM
 * listing serves both steps. First fetch new messages and save the cursors,
 * then recheck recent messages in active conversations. Hidden DMs, age-tier
 * rescans, call details, poll voters, emoji downloads and attachment
 * recovery stay with the full sync.
 */

import type { SyncSource } from "../../sync/types";
import { buildChannelContext } from "./event-converter";
import { runFastPass } from "./fast-pass";
import { recheckRecentDMs } from "./recent-dms";
import { discordSyncSource } from "./sync";

export const discordDmsSyncSource: SyncSource = {
  name: "discord-dms",
  description: "Sync new messages and recent changes in Discord DMs and group DMs",
  enabled: true,
  defaultInterval: "2m",

  canSync: () => discordSyncSource.canSync(),

  sync: (options) =>
    runFastPass({
      source: "discord-dms",
      quietReason: "No new or changed DM messages",
      watches: (channel) => !channel.guild_id,
      list: async (client, _state, _onForbidden, app) =>
        (app ?? await client.fetchDMChannels()).map((channel) => ({ channel, context: buildChannelContext(channel), app: !!app })),
      recheck: recheckRecentDMs,
      update: (latest, channels) => {
        const channelIds = channels.map(({ channel }) => channel.id);
        latest.knownDMChannelIds = [...new Set([...latest.knownDMChannelIds, ...channelIds])];
      },
    }, options),
};
