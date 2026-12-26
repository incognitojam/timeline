export const DISCORD_SUBSCRIPTION = "/api/discord/subscription";
export const DISCORD_SUBSCRIPTIONS_KEY = "discord-subscriptions";

export type DiscordSubscription =
  | { active: false; unavailable?: string }
  | { active: true; id: string; lastAccepted: string | null; problem: string | null };
