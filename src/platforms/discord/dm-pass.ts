/**
 * Discord DM pass: a fast pass (fast-pass.ts) over DMs and group DMs. One DM
 * listing, then only the DMs with new messages are fetched. Servers, hidden
 * DMs, reaction rescans, call details, poll voters, emoji downloads and
 * attachment recovery stay with the full sync.
 */

import type { SyncSource } from "../../sync/types";
import { buildChannelContext } from "./event-converter";
import { runFastPass } from "./fast-pass";
import { discordSyncSource } from "./sync";

export const discordDmsSyncSource: SyncSource = {
  name: "discord-dms",
  description: "Sync new Discord DMs and group DMs between full Discord syncs",
  enabled: true,
  defaultInterval: "2m",

  canSync: () => discordSyncSource.canSync(),

  sync: (options) =>
    runFastPass({
      source: "discord-dms",
      quietReason: "No new DM messages",
      list: async (client) =>
        (await client.fetchDMChannels()).map((channel) => ({ channel, context: buildChannelContext(channel) })),
      update: (latest, channelIds) => {
        latest.knownDMChannelIds = [...new Set([...latest.knownDMChannelIds, ...channelIds])];
      },
    }, options),
};
