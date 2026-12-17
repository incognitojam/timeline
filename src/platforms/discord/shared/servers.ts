/**
 * Window for a Discord server's participant leaderboard: all time, the
 * trailing 12 months, or a UTC calendar year such as "2025".
 */
export type DiscordLeaderboardPeriod = "all" | "12m" | `${number}`;

export function isDiscordLeaderboardPeriod(value: string): value is DiscordLeaderboardPeriod {
  return value === "all" || value === "12m" || /^\d{4}$/.test(value);
}

export interface DiscordServerParticipant {
  identifier: string;
  name: string;
  contactId: number | null;
  avatarUrl: string | null;
  messages: number;
  words: number;
}

export interface DiscordServerLeaderboard {
  period: DiscordLeaderboardPeriod;
  /** Every visible human sender in the period, ordered by messages sent. */
  participants: DiscordServerParticipant[];
}
