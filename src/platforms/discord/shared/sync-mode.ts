/** How often the Discord sync visits a server (docs/user/source-setup.md). */
export const GUILD_SYNC_MODES = ["frequent", "normal", "off"] as const;
export type GuildSyncMode = (typeof GUILD_SYNC_MODES)[number];

export function isGuildSyncMode(value: unknown): value is GuildSyncMode {
  return (GUILD_SYNC_MODES as readonly unknown[]).includes(value);
}
