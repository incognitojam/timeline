export const T3_API = "/api/integrations/t3";
export const T3_FOLLOWS = T3_API + "/follows";

export interface T3Follow {
  id: string;
  target?: T3Target & { environmentId: string };
  title: string;
  source?: string;
  server?: string;
  filter?: boolean;
  eventId?: number;
  gmailThread?: string;
  agent: boolean;
  lastAccepted: string | null;
  problem: string | null;
  paused?: boolean;
}
export const T3_CALLBACK = "/oauth/t3/callback";
export const T3_AGENT_LABEL = "T3 Code (managed)";
export const T3_LOCAL_MCP_URL = "http://127.0.0.1:3773/mcp";

export function isLocalT3McpUrl(url: string): boolean {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/mcp\/?$/.test(url) && URL.canParse(url);
}

export function t3ChatUrl(environment: string, id: string) {
  if (!id || id === "." || id === "..") return;
  return `t3code://threads/${environment}/${encodeURIComponent(id)}`;
}

export interface T3Workspace {
  id: string;
  title: string;
  folder: string;
  status: "ready" | "missing" | "needs-mcp" | "conflict" | "archived" | "unknown";
}

export interface T3Integration {
  connection: {
    state: "disconnected" | "connected" | "expired";
    url?: string;
    detectedUrl?: string;
    expiresAt?: number;
  };
  automatic: boolean;
  restoreAccess?: boolean;
  workspaces: T3Workspace[];
  error?: string;
}

export interface T3Choice {
  id: string;
  title: string;
}

export interface T3Target {
  project: T3Choice;
  chat: T3Choice;
}

export type FollowSource = "discord" | "google-messages" | "whatsapp";
export function subscriptionPath(source: FollowSource) {
  return `/api/${source}/subscription`;
}
export const DISCORD_SUBSCRIPTION = subscriptionPath("discord");
export const GOOGLE_MESSAGES_SUBSCRIPTION = subscriptionPath("google-messages");
export const WHATSAPP_SUBSCRIPTION = subscriptionPath("whatsapp");

export type ConversationSubscription = { rows: ConversationFollow[]; direct: boolean; unavailable?: string };
export type ConversationFollow = { agent?: boolean; target?: T3Target; id: string; lastAccepted: string | null; problem: string | null };
