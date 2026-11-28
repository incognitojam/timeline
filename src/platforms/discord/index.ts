import type { PlatformModule } from "../registry";
import { discordDmsSyncSource } from "./dm-pass";
import { discordMeta } from "./meta";
import { discordConversationRefresh } from "./refresh";
import { renderDiscordEvent } from "./render";
import { discordServersSyncSource } from "./server-pass";
import { discordSyncSource } from "./sync";

export const discordPlatform: PlatformModule = {
  meta: discordMeta,
  syncSources: [discordSyncSource, discordDmsSyncSource, discordServersSyncSource],
  conversationRefresh: discordConversationRefresh,
  renderers: { discord: { version: 2, render: renderDiscordEvent } },
  loadSeeds: async () => [(await import("./seed")).discordSeed],
};
