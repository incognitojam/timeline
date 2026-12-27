export interface DiscordContextMessage {
  id: number;
  timestamp: string;
  author: string | null;
  content: string | null;
  relation: "parent" | "reply" | "nearby";
}
