import GmailSearchReview from "./platforms/google/gmail/GmailSearchReview";
import { Route, type RoutePreloadFunc, Router } from "@solidjs/router";
import { type Component, Suspense } from "solid-js";
import AgentAccessView from "./components/AgentAccessView";
import RecordingsView from "./components/RecordingsView";
import AttachmentsView from "./components/AttachmentsView";
import ContactsView from "./components/ContactsView";
import ConversationsListView, {
  AiChatsListView,
  CodingConversationsListView,
} from "./components/ConversationsListView";
import ConversationView from "./components/ConversationView";
import PersonConversationView from "./components/PersonConversationView";
import DiscordServersView from "./platforms/discord/DiscordServersView";
import DiscordServerView from "./platforms/discord/DiscordServerView";
import EvalView from "./components/EvalView";
import JudgeView from "./components/JudgeView";
import EventRedirect from "./components/EventRedirect";
import HealthDashboard from "./components/HealthDashboard";
import InboxSourceView from "./components/InboxSourceView";
import Layout from "./components/Layout";
import McpSessionDetailView from "./components/McpSessionDetailView";
import McpSessionsView from "./components/McpSessionsView";
import MemoryNoteView from "./components/MemoryNoteView";
import MemoryProjectView from "./components/MemoryProjectView";
import MemoryView from "./components/MemoryView";
import MusicOverview from "./platforms/spotify/MusicOverview";
import MusicExclusionsView from "./platforms/spotify/MusicExclusionsView";
import MusicPlaylistView from "./platforms/spotify/MusicPlaylistView";
import SearchView from "./components/SearchView";
import IndexingView from "./components/IndexingView";
import BackupsView from "./components/BackupsView";
import SettingsView from "./components/SettingsView";
import SyncSourceDetailView from "./components/SyncSourceDetailView";
import SyncView from "./components/SyncView";
import T3FollowingView from "./components/T3FollowingView";
import T3IntegrationView from "./components/T3IntegrationView";
import TimelineView from "./components/TimelineView";
import WakaTimeOverview from "./platforms/wakatime/WakaTimeOverview";
import WakaTimeProjectView from "./platforms/wakatime/WakaTimeProjectView";
import { newestConversationPage, queryOptions } from "./lib/queries";
import { queryClient } from "./lib/query-client";
import { ATTACHMENTS_PAGE_SIZE, CONVERSATIONS_PAGE_SIZE, MCP_CALL_LIMIT, MCP_SESSION_LIMIT, SYNC_HISTORY_LIMIT, SYNC_SOURCE_HISTORY_LIMIT } from "./lib/query-params";
import { parseQuery } from "./lib/query-parser";
import { normalizeRouteParam, routePageOffset } from "./lib/route-params";
import { parseEventIdFromHash, ROUTES, safeDecode } from "./lib/routes";
import { resolveTimelineDate } from "./lib/timelineDate";

function RouteFallback(props: { label: string }) {
  return (
    <div class="h-full flex items-center justify-center text-sm text-muted-foreground">
      Loading {props.label}...
    </div>
  );
}

function suspenseRoute(component: Component, label: string): Component {
  const Component = component;
  return function SuspenseRoute() {
    return (
      <Suspense fallback={<RouteFallback label={label} />}>
        <Component />
      </Suspense>
    );
  };
}

const preloadTimeline: RoutePreloadFunc = ({ location }) => {
  const date = resolveTimelineDate(location.query.date);
  return queryClient.prefetchQuery(queryOptions.dayEvents({ date }));
};

const preloadContacts: RoutePreloadFunc = ({ location }) => {
  const idParam = normalizeRouteParam(location.query.id);
  const contactId = idParam ? parseInt(idParam, 10) : undefined;
  const unlinked = normalizeRouteParam(location.query.unlinked);
  const source = normalizeRouteParam(location.query.source);
  const preloads: Promise<unknown>[] = [
    queryClient.prefetchQuery(queryOptions.contacts({ includeHidden: false })),
    queryClient.prefetchQuery(queryOptions.unlinkedIdentities()),
    queryClient.prefetchQuery(queryOptions.skippedIdentities()),
    queryClient.prefetchQuery(queryOptions.linkSuggestions()),
  ];
  if (contactId !== undefined && Number.isFinite(contactId)) {
    preloads.push(
      queryClient.prefetchQuery(queryOptions.contact(contactId)),
      queryClient.prefetchQuery(queryOptions.contactEvents(contactId, { limit: 20 })),
      queryClient.prefetchQuery(queryOptions.contactSuggestions(contactId)),
    );
  }
  if (unlinked && source) {
    preloads.push(
      queryClient.prefetchQuery(
        queryOptions.identityEvents({ identifier: unlinked, platform: source }, { limit: 20 }),
      ),
    );
  }
  return Promise.all(preloads);
};

function conversationListParams(query: Parameters<RoutePreloadFunc>[0]["location"]["query"]) {
  return {
    search: normalizeRouteParam(query.search) || undefined,
    source: normalizeRouteParam(query.source) || undefined,
    limit: CONVERSATIONS_PAGE_SIZE,
    offset: routePageOffset(query.page, CONVERSATIONS_PAGE_SIZE),
  };
}

const preloadConversations: RoutePreloadFunc = ({ location }) => {
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.conversations({ scope: "messages", ...conversationListParams(location.query) })),
    queryClient.prefetchQuery(queryOptions.conversationSources("messages")),
  ]);
};

const preloadAiChats: RoutePreloadFunc = ({ location }) => {
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.conversations({ scope: "assistants", ...conversationListParams(location.query) })),
    queryClient.prefetchQuery(queryOptions.conversationSources("assistants")),
  ]);
};

const preloadCodingConversations: RoutePreloadFunc = ({ location }) => {
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.codingAgentConversations({
      ...conversationListParams(location.query),
      project: normalizeRouteParam(location.query.project) || undefined,
      unassigned: normalizeRouteParam(location.query.unassigned) === "1" || undefined,
    })),
    queryClient.prefetchQuery(queryOptions.codingAgentConversationFilters()),
  ]);
};

const preloadSearch: RoutePreloadFunc = ({ location }) => {
  return queryClient.prefetchInfiniteQuery(
    queryOptions.searchEvents(parseQuery(normalizeRouteParam(location.query.q)), true),
  );
};

const preloadSync: RoutePreloadFunc = () => {
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.serviceStatus()),
    queryClient.prefetchQuery(queryOptions.syncHistory({ limit: SYNC_HISTORY_LIMIT })),
    queryClient.prefetchQuery(queryOptions.inboxSources()),
  ]);
};

const preloadInboxSource: RoutePreloadFunc = () => queryClient.prefetchQuery(queryOptions.inboxSources());

const preloadSettings: RoutePreloadFunc = () => {
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.serviceStatus()),
    queryClient.prefetchQuery(queryOptions.networkSettings()),
  ]);
};

const preloadSyncSource: RoutePreloadFunc = ({ params }) => {
  const source = safeDecode(params.source ?? "");
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.serviceStatus()),
    queryClient.prefetchQuery(queryOptions.syncSources()),
    queryClient.prefetchQuery(queryOptions.syncHistory({ source, limit: SYNC_SOURCE_HISTORY_LIMIT })),
  ]);
};

const preloadEval: RoutePreloadFunc = () => {
  return queryClient.prefetchQuery(queryOptions.evalCases());
};

const preloadAttachments: RoutePreloadFunc = () => {
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.attachmentsStats()),
    queryClient.prefetchInfiniteQuery(queryOptions.attachments({ limit: ATTACHMENTS_PAGE_SIZE })),
  ]);
};

const preloadMusicPlaylist: RoutePreloadFunc = ({ params }) => {
  return queryClient.prefetchQuery(queryOptions.musicPlaylist(params.id));
};

const preloadMemoryIndex: RoutePreloadFunc = () => {
  return queryClient.prefetchQuery(queryOptions.memoryIndex());
};

const preloadMemoryNote: RoutePreloadFunc = ({ params, location }) => {
  return Promise.all([
    queryClient.prefetchQuery(queryOptions.memoryIndex()),
    queryClient.prefetchQuery(queryOptions.memoryNote(normalizeRouteParam(location.query.project), params.name ?? "")),
  ]);
};

const preloadConversation: RoutePreloadFunc = ({ params, location }) => {
  // A link to one message opens a window around it, not the newest page.
  if (parseEventIdFromHash(location.hash) !== undefined) return;
  return queryClient.prefetchQuery(queryOptions.conversationPage(
    newestConversationPage(safeDecode(params.source ?? ""), safeDecode(params.conversationId ?? ""),
      (location.state as { sourceAccount?: string } | null)?.sourceAccount),
  ));
};

const preloadMcpSessions: RoutePreloadFunc = () => {
  return queryClient.prefetchQuery(queryOptions.mcpSessions({ limit: MCP_SESSION_LIMIT, offset: 0 }));
};

const preloadMcpSession: RoutePreloadFunc = ({ params }) => {
  const sessionId = params.id ? safeDecode(params.id) : undefined;
  return queryClient.prefetchQuery(queryOptions.mcpSession(sessionId, { limit: MCP_CALL_LIMIT, offset: 0 }));
};

export default function App() {
  return (
    <Router root={Layout} scrollRestoration>
      <Route path={ROUTES.TIMELINE} component={TimelineView} preload={preloadTimeline} />
      <Route path={ROUTES.CONTACTS} component={ContactsView} preload={preloadContacts} />
      <Route path={ROUTES.CONVERSATIONS} component={suspenseRoute(ConversationsListView, "conversations")} preload={preloadConversations} />
      <Route path={ROUTES.SERVERS} component={suspenseRoute(DiscordServersView, "servers")} />
      <Route path={ROUTES.SERVER} component={suspenseRoute(DiscordServerView, "server")} />
      <Route path={ROUTES.HEALTH} component={suspenseRoute(HealthDashboard, "health")} />
      <Route path={ROUTES.CODING} component={suspenseRoute(WakaTimeOverview, "coding")} />
      <Route path={ROUTES.CODING_PROJECT} component={suspenseRoute(WakaTimeProjectView, "project")} />
      <Route path={ROUTES.CODING_CONVERSATIONS} component={suspenseRoute(CodingConversationsListView, "coding agent sessions")} preload={preloadCodingConversations} />
      <Route path={ROUTES.AI_CHATS} component={suspenseRoute(AiChatsListView, "AI chats")} preload={preloadAiChats} />
      <Route path={ROUTES.MUSIC} component={suspenseRoute(MusicOverview, "music")} />
      <Route path={ROUTES.MUSIC_PLAYLIST} component={suspenseRoute(MusicPlaylistView, "playlist")} preload={preloadMusicPlaylist} />
      <Route path={ROUTES.MUSIC_EXCLUDED} component={suspenseRoute(MusicExclusionsView, "music exclusions")} />
      <Route path={ROUTES.SEARCH} component={suspenseRoute(SearchView, "search")} preload={preloadSearch} />
      <Route path={ROUTES.SYNC} component={suspenseRoute(SyncView, "sync")} preload={preloadSync} />
      <Route path={ROUTES.SETTINGS} component={suspenseRoute(SettingsView, "settings")} preload={preloadSettings} />
      <Route path={ROUTES.BACKUPS} component={suspenseRoute(BackupsView, "backups")} />
      <Route path={ROUTES.INDEXING} component={suspenseRoute(IndexingView, "indexing")} />
      <Route path={ROUTES.T3_FOLLOWING} component={suspenseRoute(T3FollowingView, "Following in T3 Code")} />
      <Route path={ROUTES.T3_INTEGRATION} component={suspenseRoute(T3IntegrationView, "T3 Code")} />
      <Route path={ROUTES.SYNC_SOURCE} component={suspenseRoute(SyncSourceDetailView, "sync source")} preload={preloadSyncSource} />
      <Route path={ROUTES.INBOX_SOURCE} component={suspenseRoute(InboxSourceView, "inbox source")} preload={preloadInboxSource} />
      <Route path={ROUTES.RECORDINGS} component={suspenseRoute(RecordingsView, "recordings")} />
      <Route path={ROUTES.ATTACHMENTS} component={suspenseRoute(AttachmentsView, "attachments")} preload={preloadAttachments} />
      <Route path={ROUTES.EVAL} component={suspenseRoute(EvalView, "eval")} preload={preloadEval} />
      <Route path={ROUTES.EVAL_JUDGE} component={suspenseRoute(JudgeView, "judge")} />
      <Route path={ROUTES.GMAIL_REVIEW} component={suspenseRoute(GmailSearchReview, "Gmail search")} />
      <Route path={ROUTES.AGENT_ACCESS} component={suspenseRoute(AgentAccessView, "agent access")} />
      <Route path={ROUTES.MCP} component={suspenseRoute(McpSessionsView, "agent activity")} preload={preloadMcpSessions} />
      <Route path={ROUTES.MEMORY} component={suspenseRoute(MemoryView, "memory")} preload={preloadMemoryIndex} />
      <Route path={ROUTES.MEMORY_PROJECT} component={suspenseRoute(MemoryProjectView, "project")} preload={preloadMemoryIndex} />
      <Route path={ROUTES.MEMORY_NOTE} component={suspenseRoute(MemoryNoteView, "note")} preload={preloadMemoryNote} />
      <Route path={ROUTES.MCP_SESSION} component={suspenseRoute(McpSessionDetailView, "MCP session")} preload={preloadMcpSession} />
      <Route path={ROUTES.CONVERSATION} component={suspenseRoute(ConversationView, "conversation")} preload={preloadConversation} />
      <Route path={ROUTES.PERSON} component={suspenseRoute(PersonConversationView, "conversation")} />
      <Route path={ROUTES.EVENT} component={suspenseRoute(EventRedirect, "event")} />
    </Router>
  );
}
