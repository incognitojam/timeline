import { CHAT_ASSISTANT_SOURCES, CODING_AGENT_SOURCES } from "@shared/grouping";
import type { HealthWindowSelection } from "@shared/health-periods";

import { ROUTES } from "@shared/page-routes";
import type { ConversationListItem } from "./api";

export { ROUTES };

/**
 * Routes whose page scrolls the window rather than a box of its own, so the
 * router restores its place on Back and Forward. The shell grows with these
 * pages; every other route keeps a locked one-screen shell. A page listed here
 * must not set its own height or overflow.
 */
export const DOCUMENT_SCROLL_ROUTES: readonly string[] = [ROUTES.RECORDINGS, ROUTES.MEMORY, ROUTES.MEMORY_PROJECT, ROUTES.MEMORY_NOTE];

export type NavigationIcon =
  | "timeline"
  | "people"
  | "conversations"
  | "search"
  | "health"
  | "coding"
  | "assistants"
  | "recordings"
  | "music"
  | "sync"
  | "settings"
  | "attachments"
  | "mcp"
  | "activity"
  | "memory"
  | "eval";

export type NavigationSection = "primary" | "utility";

export interface NavigationItem {
  path: string;
  label: string;
  documentTitle?: string;
  icon: NavigationIcon;
  section: NavigationSection;
  mobile: boolean;
  // Shown directly in the desktop rail; otherwise behind the rail's More menu.
  rail: boolean;
  activePaths: readonly string[];
}

/** Product name, shared by the document-title composers. */
export const APP_NAME = "Timeline";

function routePrefix(route: string): string {
  return route.split("/:")[0];
}

// Conversation detail pages for these sources, so an AI conversation highlights
// the page that lists it rather than Messages.
function conversationPathsFor(sources: readonly string[]): string[] {
  return sources.map((source) => buildConversationsPathPrefix(source));
}

function buildConversationsPathPrefix(source: string): string {
  return `${routePrefix(ROUTES.CONVERSATION)}/${encodeURIComponent(source)}`;
}

/**
 * The app's route hierarchy, shared by adaptive navigation and document titles.
 * Detail routes live under the destination a person would use to find them.
 */
export const NAV_ITEMS = [
  {
    path: ROUTES.TIMELINE,
    label: "Timeline",
    icon: "timeline",
    section: "primary",
    mobile: true,
    rail: true,
    activePaths: [ROUTES.TIMELINE, routePrefix(ROUTES.EVENT)],
  },
  {
    path: ROUTES.CONTACTS,
    label: "People",
    documentTitle: "Contacts",
    icon: "people",
    section: "primary",
    mobile: true,
    rail: true,
    activePaths: [ROUTES.CONTACTS, routePrefix(ROUTES.PERSON)],
  },
  {
    path: ROUTES.CONVERSATIONS,
    label: "Messages",
    documentTitle: "Conversations",
    icon: "conversations",
    section: "primary",
    mobile: true,
    rail: true,
    activePaths: [
      ROUTES.CONVERSATIONS,
      routePrefix(ROUTES.CONVERSATION),
      ROUTES.SERVERS,
      routePrefix(ROUTES.SERVER),
    ],
  },
  {
    path: ROUTES.HEALTH,
    label: "Health",
    icon: "health",
    section: "primary",
    mobile: true,
    rail: true,
    activePaths: [ROUTES.HEALTH],
  },
  {
    path: ROUTES.CODING,
    label: "Coding",
    icon: "coding",
    section: "primary",
    mobile: false,
    rail: true,
    activePaths: [ROUTES.CODING, ...conversationPathsFor(CODING_AGENT_SOURCES)],
  },
  {
    path: ROUTES.AI_CHATS,
    label: "AI chats",
    icon: "assistants",
    section: "primary",
    mobile: false,
    rail: true,
    activePaths: [ROUTES.AI_CHATS, ...conversationPathsFor(CHAT_ASSISTANT_SOURCES)],
  },
  {
    path: ROUTES.MUSIC,
    label: "Music",
    icon: "music",
    section: "primary",
    mobile: false,
    rail: true,
    activePaths: [ROUTES.MUSIC],
  },
  {
    path: ROUTES.SEARCH,
    label: "Search",
    icon: "search",
    section: "utility",
    mobile: false,
    rail: true,
    activePaths: [ROUTES.SEARCH],
  },
  {
    path: ROUTES.SYNC,
    label: "Sync",
    icon: "sync",
    section: "utility",
    mobile: false,
    rail: true,
    activePaths: [ROUTES.SYNC],
  },
  {
    path: ROUTES.SETTINGS,
    label: "Settings",
    icon: "settings",
    section: "utility",
    mobile: false,
    rail: true,
    activePaths: [ROUTES.SETTINGS],
  },
  {
    path: ROUTES.RECORDINGS,
    label: "Recordings",
    icon: "recordings",
    section: "utility",
    mobile: false,
    rail: false,
    activePaths: [ROUTES.RECORDINGS],
  },
  {
    path: ROUTES.ATTACHMENTS,
    label: "Attachments",
    icon: "attachments",
    section: "utility",
    mobile: false,
    rail: false,
    activePaths: [ROUTES.ATTACHMENTS],
  },
  {
    path: ROUTES.MEMORY,
    label: "Memory",
    icon: "memory",
    section: "utility",
    mobile: false,
    rail: false,
    activePaths: [ROUTES.MEMORY],
  },
  {
    path: ROUTES.AGENT_ACCESS,
    label: "Agent access",
    icon: "mcp",
    section: "utility",
    mobile: false,
    rail: false,
    activePaths: [ROUTES.AGENT_ACCESS, ROUTES.GMAIL_REVIEW],
  },
  {
    path: ROUTES.MCP,
    label: "Agent activity",
    icon: "activity",
    section: "utility",
    mobile: false,
    rail: false,
    activePaths: [ROUTES.MCP],
  },
  {
    path: ROUTES.EVAL,
    label: "Evaluations",
    documentTitle: "Eval",
    icon: "eval",
    section: "utility",
    mobile: false,
    rail: false,
    activePaths: [ROUTES.EVAL],
  },
] as const satisfies readonly NavigationItem[];

export const PRIMARY_NAV_ITEMS = NAV_ITEMS.filter((item) => item.section === "primary");
export const UTILITY_NAV_ITEMS = NAV_ITEMS.filter((item) => item.section === "utility");
export const MOBILE_NAV_ITEMS = NAV_ITEMS.filter((item) => item.mobile);
export const MOBILE_MORE_ITEMS = NAV_ITEMS.filter((item) => !item.mobile);
export const RAIL_UTILITY_ITEMS = UTILITY_NAV_ITEMS.filter((item) => item.rail);
export const RAIL_MORE_ITEMS = NAV_ITEMS.filter((item) => !item.rail);

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  if (prefix === ROUTES.TIMELINE) return pathname === ROUTES.TIMELINE;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

// The item owning a path is the one with the most specific matching prefix,
// so `/conversation/codex/...` belongs to Coding rather than Messages.
export function navigationItemForPath(pathname: string): NavigationItem | undefined {
  let best: { item: NavigationItem; length: number } | undefined;
  for (const item of NAV_ITEMS) {
    for (const path of item.activePaths) {
      if (matchesPathPrefix(pathname, path) && (!best || path.length > best.length)) {
        best = { item, length: path.length };
      }
    }
  }
  return best?.item;
}

export function isNavigationItemActive(item: NavigationItem, pathname: string): boolean {
  return navigationItemForPath(pathname) === item;
}

/**
 * Stable deep-link to a single event. `<base>/event/<id>` redirects to the
 * canonical timeline view scrolled (and pane-opened) on that event.
 */
export function buildEventUrl(eventId: number): string {
  return `/event/${eventId}`;
}

export function parseEventIdFromHash(hash: string): number | undefined {
  const match = hash?.match(/^#event-(\d+)$/);
  return match ? parseInt(match[1], 10) : undefined;
}

export function buildSearchUrl(query?: string): string {
  return query ? `/search?q=${encodeURIComponent(query)}` : "/search";
}

export function buildJudgeUrl(question?: string): string {
  return question ? `${ROUTES.EVAL_JUDGE}?q=${encodeURIComponent(question)}` : ROUTES.EVAL_JUDGE;
}

export function isWhatsAppGroup(source: string, conversationId: string) {
  return source === "whatsapp" && conversationId.endsWith("@g.us");
}

// The same group can belong to two WhatsApp accounts. Keep the owner's
// number in navigation state so copying a conversation URL doesn't share it.
export function conversationLinkProps(row: ConversationListItem) {
  if (isWhatsAppGroup(row.source, row.conversationId) && row.sourceAccount) {
    return { state: JSON.stringify({ sourceAccount: row.sourceAccount }), preload: false };
  }
}

export function buildConversationUrl(source: string, conversationId: string, eventId?: number): string {
  const hash = eventId ? `#event-${eventId}` : "";
  return `/conversation/${encodeURIComponent(source)}/${encodeURIComponent(conversationId)}${hash}`;
}

/** A person's one-to-one conversations from several sources in one stream; `key` is `contact:<id>`. */
export function buildPersonUrl(key: string): string {
  return `/person/${encodeURIComponent(key)}`;
}

/** Detail page for a Discord server (guild). Uses the stable guild id. */
export function buildDiscordServerUrl(guildId: string): string {
  return `/server/discord/${encodeURIComponent(guildId)}`;
}

export function buildContactsUrl(params?: {
  id?: number;
  unlinked?: string;
  source?: string;
  view?: string;
  search?: string;
}): string {
  const searchParams = new URLSearchParams();
  if (params?.id) searchParams.set("id", String(params.id));
  if (params?.unlinked) searchParams.set("unlinked", params.unlinked);
  if (params?.source) searchParams.set("source", params.source);
  if (params?.view) searchParams.set("view", params.view);
  if (params?.search) searchParams.set("search", params.search);
  const query = searchParams.toString();
  return `/contacts${query ? `?${query}` : ""}`;
}

export function buildConversationsUrl(params?: { search?: string; source?: string }): string {
  const searchParams = new URLSearchParams();
  if (params?.search) searchParams.set("search", params.search);
  if (params?.source) searchParams.set("source", params.source);
  const query = searchParams.toString();
  return `/conversations${query ? `?${query}` : ""}`;
}

export function buildAiChatsUrl(params?: { search?: string; source?: string }): string {
  const searchParams = new URLSearchParams();
  if (params?.search) searchParams.set("search", params.search);
  if (params?.source) searchParams.set("source", params.source);
  const query = searchParams.toString();
  return `${ROUTES.AI_CHATS}${query ? `?${query}` : ""}`;
}

export function buildCodingConversationsUrl(params?: {
  search?: string;
  source?: string;
  project?: string;
  unassigned?: boolean;
}): string {
  const searchParams = new URLSearchParams();
  if (params?.search) searchParams.set("search", params.search);
  if (params?.source) searchParams.set("source", params.source);
  if (params?.project) searchParams.set("project", params.project);
  if (params?.unassigned) searchParams.set("unassigned", "1");
  const query = searchParams.toString();
  return `${ROUTES.CODING_CONVERSATIONS}${query ? `?${query}` : ""}`;
}

export function buildMemoryProjectUrl(key: string): string {
  return `/memory/project/${encodeURIComponent(key)}`;
}

/** A memory note's page; `project` is "" for the account's notes. */
export function buildMemoryNoteUrl(project: string, name: string): string {
  const query = project ? `?project=${encodeURIComponent(project)}` : "";
  return `/memory/note/${encodeURIComponent(name)}${query}`;
}

export function buildMcpSessionUrl(id: string): string {
  return `/mcp-sessions/${encodeURIComponent(id)}`;
}

export function buildCodingProjectUrl(name: string, eventId?: number): string {
  const hash = eventId ? `#event-${eventId}` : "";
  return `/coding/project/${encodeURIComponent(name)}${hash}`;
}

export function buildMusicPlaylistUrl(playlistId: string): string {
  return `/music/playlist/${encodeURIComponent(playlistId)}`;
}

export function buildTimelineUrl(params?: { date?: string; map?: boolean; eventId?: number }): string {
  const searchParams = new URLSearchParams();
  if (params?.date) searchParams.set("date", params.date);
  if (params?.map) searchParams.set("map", "true");
  const hash = params?.eventId ? `#event-${params.eventId}` : "";
  const query = searchParams.toString();
  return `${ROUTES.TIMELINE}${query ? `?${query}` : ""}${hash}`;
}

type HealthUrlParams =
  | { section?: string; view?: never; mode?: never; anchor?: never }
  | ({ section?: string } & HealthWindowSelection);

export function buildHealthUrl(params?: HealthUrlParams): string {
  const searchParams = new URLSearchParams();
  if (params?.section) searchParams.set("section", params.section);
  if (params?.view) searchParams.set("view", params.view);
  if (params?.mode) searchParams.set("mode", params.mode);
  if (params?.anchor) searchParams.set("anchor", params.anchor);
  const query = searchParams.toString();
  return `/health${query ? `?${query}` : ""}`;
}

export function buildCodingUrl(preset?: string): string {
  return preset ? `/coding?preset=${encodeURIComponent(preset)}` : "/coding";
}

export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
