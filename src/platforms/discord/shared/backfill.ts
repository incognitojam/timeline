export const BOT_SECRET = { name: "DISCORD_BOT_TOKEN", label: "Bot token" };
export const BACKFILL_PATH = "/api/sync/sources/discord/reaction-backfill";

export type BackfillCommand =
  | { action: "status" }
  | { action: "access"; guild: string }
  | { action: "preview"; guild: string; channel: string }
  | { action: "start"; id: string }
  | { action: "stop"; id: string };

export interface BackfillStats {
  channels: number;
  messages: number;
  candidates: number;
  saved: number;
  changed: number;
  unavailable: number;
  denied: number;
  invalid: number;
  raced: number;
}

export interface BackfillRun {
  id: string;
  guild: string;
  channel: string;
  before: string;
  stats: BackfillStats;
  state: "running" | "stopping" | "stopped" | "complete" | "failed";
  failure?: string;
}

export interface BackfillResponse {
  bot?: "store" | "environment" | null;
  botRevision?: string | null;
  access?: { joined: true } | { joined: false; applicationId: string };
  preview?: { id: string; stats: BackfillStats };
  run?: BackfillRun;
}
