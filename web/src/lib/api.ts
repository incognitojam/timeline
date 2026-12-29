import { TIMELINE_UPLOAD_LIMIT } from "@platforms/google/location/meta";
import { BROWSER_UPLOAD_LIMIT } from "@shared/inbox-upload";
import { GMAIL_REVIEW_API, GMAIL_SUBSCRIPTIONS, type GmailOption, type GmailSubscription, type GmailReview, type GmailReviewAction } from "@platforms/google/gmail/shared/search";
import type { DiscordContextMessage } from "@platforms/discord/shared/search-context";
import { doubts, type StatementLayout, type StatementPreview } from "@platforms/bank/shared/statement";
import type { T3ProjectIcon } from "@platforms/t3code/shared/project-icon";
import type { TranscriptCorrection } from "@shared/transcript-corrections";
import type { RecordingsPage } from "@shared/recordings";
import type { CallWaveform } from "@shared/call-waveform";
import type { VocabularyChange, Vocabulary } from "@shared/keyterms";
import { BACKFILL_PATH, type BackfillCommand, type BackfillResponse } from "@platforms/discord/shared/backfill";
import type { GmailPreview } from "@platforms/google/gmail/shared/preview";
import { GMAIL_CONNECT, GOOGLE_HEALTH_CONNECT, MAX_OAUTH_CLIENT_BYTES } from "@shared/oauth";
import type { WorkoutRoute } from "@platforms/google/health/shared/exercise";
import { canonicalPart, type ClaudePart } from "@platforms/claude/shared/parts";
import type { RecordingContactEdit } from "@shared/recording-contacts";
import type { GuildSyncMode, GuildTimelineMode } from "@platforms/discord/shared/sync-mode";
import type { JudgementInput, JudgementSummary } from "@shared/judging";
import type { LiveStatus } from "@shared/live-status";
import type { ConversationRangeExportFormat } from "@shared/conversation-export";
import type { DiscordLeaderboardPeriod, DiscordServerLeaderboard } from "@platforms/discord/shared/servers";
import type {
  MusicExclusion,
  MusicExclusionRequest,
  MusicExclusionsResponse,
  MusicPeriod,
  MusicAlbumRankings,
  MusicRankingsOverview,
  MusicRecentResponse,
} from "@platforms/spotify/shared/music";
import { subscriptionPath, type ConversationSubscription, type FollowSource, T3_API, type T3Integration, type T3Target, type T3Choice } from "@shared/t3-integration";
import type { IndexingStatus } from "@shared/indexing";
import type { BackupStatus } from "@shared/backup-status";
import type { NetworkSettings } from "@shared/network-settings";
import type { MemoryImportLinks, MemoryImportResult, MemoryIndexWithContacts, MemoryNote, MemoryVersion } from "@shared/memory";
import type { ReleaseStatus } from "@shared/releases";
import type { SourceFreshness } from "@shared/source-freshness";
import type { TimelineServiceStatus, VersionInfo } from "@shared/version";
import type { ContactPhotoSummary, EventParticipant } from "@shared/types";
import { UNEXPECTED_ERROR } from "@shared/api-error";
import type {
  AttachmentDescriptionHistoryPoint,
  AttachmentDescriptionHistoryResponse,
  AttachmentDetail,
  AttachmentDescriptionEntry,
  AttachmentListItem,
  AttachmentsListResponse,
  AttachmentsStats,
  AttachmentStatus,
  DescribeAttachmentRequest,
  DescribeAttachmentResponse,
} from "@shared/attachments";
import { INVALID_CONTACT_FILTER_MESSAGE, parseContactFilterId } from "./query-parser";
export type {
  AttachmentDescriptionHistoryPoint,
  AttachmentDescriptionHistoryResponse,
  AttachmentDetail,
  AttachmentDescriptionEntry,
  AttachmentListItem,
  AttachmentsListResponse,
  AttachmentsStats,
  AttachmentStatus,
  DescribeAttachmentRequest,
  DescribeAttachmentResponse,
};
export type { VersionInfo };
import type { Contact, ContactIdentity, ContactMemory, ContactWithStats, LinkSuggestion, SkippedIdentity, TimelineEvent, UnlinkedIdentity } from "./types";

// Contact API helpers
const API_BASE = typeof window !== "undefined" ? "" : "http://localhost:3001";

// ============================================================================
// Auth API
// ============================================================================

export interface AuthStatus {
  authenticated: boolean;
  authEnabled: boolean;
}

export async function fetchAuthStatus(): Promise<AuthStatus> {
  const res = await fetch(`${API_BASE}/api/auth/status`, {
    credentials: "include",
  });
  return parseAuthStatus(res);
}

async function parseAuthStatus(res: Response): Promise<AuthStatus> {
  const data = await parseApiJson<unknown>(res, "Failed to check authentication status");
  if (
    typeof data !== "object" ||
    data === null ||
    !("authenticated" in data) ||
    typeof data.authenticated !== "boolean" ||
    !("authEnabled" in data) ||
    typeof data.authEnabled !== "boolean"
  ) {
    throw new Error("Invalid authentication status response");
  }

  return {
    authenticated: data.authenticated,
    authEnabled: data.authEnabled,
  };
}

export async function login(password: string): Promise<{ success?: boolean; error?: string }> {
  // Use Basic Auth to authenticate - server sets cookie on success
  const res = await fetch(`${API_BASE}/api/auth/status`, {
    headers: { Authorization: "Basic " + btoa(":" + password) },
    credentials: "include",
  });
  const data = await parseAuthStatus(res);
  return data.authenticated ? { success: true } : { error: "Invalid password" };
}

export async function logout(): Promise<void> {
  const res = await fetch(`${API_BASE}/api/auth/logout`, {
    method: "POST",
    credentials: "include",
  });
  await parseApiJson(res, "Failed to sign out");
}

// ============================================================================
// Fetch wrapper with credentials and 401 handling
// ============================================================================

async function apiFetch(url: string, options?: RequestInit): Promise<Response> {
  const res = await fetch(url, {
    ...options,
    credentials: "include",
  });

  if (res.status === 401) signalAuthRequired();

  return res;
}

/** Ask the layout to show its login form. */
export function signalAuthRequired(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("auth:required"));
}

/** A failed API response. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Empty when the server did not send a JSON object. */
    readonly body: Record<string, unknown> = {},
    /** Whether `message` is the server's own reason, rather than ours for a failure it did not explain. */
    readonly explained = false,
  ) {
    super(message);
  }
}

/**
 * Reads a JSON response. Every failed response throws an ApiError with the
 * server's reason, or `fallbackError` when it gave none.
 */
export async function parseApiJson<T>(res: Response, fallbackError: string): Promise<T> {
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // An error page or an empty body.
    throw new ApiError(fallbackError, res.status);
  }
  if (res.ok) return data as T;
  const body = typeof data === "object" && data !== null ? data as Record<string, unknown> : {};
  // Uploads send a code in `error` and the readable reason in `message`.
  const reason = [body.message, body.error].find((value) => typeof value === "string" && value !== UNEXPECTED_ERROR);
  throw typeof reason === "string"
    ? new ApiError(reason, res.status, body, true)
    : new ApiError(fallbackError, res.status, body);
}

// ============================================================================
// Stats API
// ============================================================================

export interface StatsData {
  total_events: number;
  sources: { source: string; type: string; count: number }[];
  date_range: { earliest: string | null; latest: string | null };
}

export async function fetchStats(): Promise<StatsData> {
  const res = await apiFetch(`${API_BASE}/api/stats`);
  return parseApiJson(res, "Failed to fetch stats");
}

// ============================================================================
// Day API
// ============================================================================

export interface DayContextData {
  archiveEmpty?: boolean;
  gmailAvailable?: boolean;
  date: string;
  centerTimestamp: string;
  events: TimelineEvent[];
  discordTimeline?: Record<string, GuildTimelineMode>;
  attachments?: Record<number, Attachment[]>;
  /** Call events each call recording recorded, keyed by recording event id. */
  callLinks?: Record<number, TimelineEvent[]>;
  /** Audio belonging to calls on this day, even if it started after midnight. */
  callRecordings?: Record<number, TimelineEvent[]>;
  summary: {
    totalEvents: number;
    bySource: { source: string; count: number }[];
    byType: { type: string; count: number }[];
    timeRange: { earliest: string | null; latest: string | null };
  };
}

export async function fetchClaudeProjects(signal: AbortSignal) {
  const res = await apiFetch(`${API_BASE}/api/claude/projects`, { signal });
  return parseApiJson<{ projects: { id: string; name: string }[] }>(res, "Could not load Claude projects");
}

export async function fetchWorkoutRoute(id: number, signal: AbortSignal) {
  const res = await apiFetch(`${API_BASE}/api/events/${id}/workout-route`, { signal });
  if (res.status === 404) return { tracks: null };
  return parseApiJson<{ tracks: WorkoutRoute | null }>(res, "Could not load route");
}

export interface DriveRoute {
  tracks: [longitude: number, latitude: number][][] | null;
  startPlace: string | null;
  endPlace: string | null;
  connectUrl: string | null;
}

export async function fetchDriveRoute(id: number, signal: AbortSignal) {
  const res = await apiFetch(`${API_BASE}/api/events/${id}/drive-route`, { signal });
  return parseApiJson<DriveRoute>(res, "Could not load drive");
}

export async function fetchDayEvents(options: {
  date?: string;
  eventId?: number;
  timestamp?: string;
  signal: AbortSignal;
}): Promise<DayContextData> {
  const params = new URLSearchParams({ view: "timeline" });
  if (options.date) params.set("date", options.date);
  if (options.eventId) params.set("eventId", String(options.eventId));
  if (options.timestamp) params.set("timestamp", options.timestamp);
  const res = await apiFetch(`${API_BASE}/api/day?${params}`, { signal: options.signal });
  return parseApiJson(res, "Failed to fetch day events");
}

// ============================================================================
// Conversation API
// ============================================================================

export interface ConversationListItem {
  source: string;
  sourceAccount: string | null;
  conversationId: string;
  title: string;
  messageCount: number;
  firstMessage: string | null;
  lastMessage: string | null;
}

// Plain conversation lists: people (`messages`) or chat assistants. Coding-agent
// sessions list with their project via fetchCodingAgentConversations.
export type ConversationListScope = "messages" | "assistants";

export interface ConversationListParams {
  scope: ConversationListScope;
  search?: string;
  source?: string;
  limit?: number;
  offset?: number;
}

export async function fetchConversations(
  params: ConversationListParams & { signal: AbortSignal },
): Promise<{ conversations: ConversationListItem[]; total: number }> {
  const searchParams = new URLSearchParams();
  if (params.scope !== "messages") searchParams.set("scope", params.scope);
  if (params?.search) searchParams.set("search", params.search);
  if (params?.source) searchParams.set("source", params.source);
  if (params?.limit) searchParams.set("limit", String(params.limit));
  if (params?.offset) searchParams.set("offset", String(params.offset));
  const res = await apiFetch(`${API_BASE}/api/conversations?${searchParams}`, { signal: params?.signal });
  return parseApiJson(res, "Failed to fetch conversations");
}

export async function fetchConversationSources(
  scope: ConversationListScope,
  signal: AbortSignal,
): Promise<{ sources: string[] }> {
  const query = scope === "messages" ? "" : `?scope=${scope}`;
  const res = await apiFetch(`${API_BASE}/api/conversations/sources${query}`, { signal });
  return parseApiJson(res, "Failed to fetch conversation sources");
}

export interface CodingAgentConversationListItem extends ConversationListItem {
  // Coding project the conversation belongs to; null when it has none.
  project: string | null;
}

export interface CodingAgentConversationListParams {
  search?: string;
  source?: string;
  project?: string;
  unassigned?: boolean;
  limit?: number;
  offset?: number;
}

export async function fetchCodingAgentConversations(
  params: CodingAgentConversationListParams & { signal: AbortSignal },
): Promise<{ conversations: CodingAgentConversationListItem[]; total: number }> {
  const searchParams = new URLSearchParams();
  if (params.search) searchParams.set("search", params.search);
  if (params.source) searchParams.set("source", params.source);
  if (params.project) searchParams.set("project", params.project);
  if (params.unassigned) searchParams.set("unassigned", "1");
  if (params.limit) searchParams.set("limit", String(params.limit));
  if (params.offset) searchParams.set("offset", String(params.offset));
  const res = await apiFetch(`${API_BASE}/api/coding/conversations?${searchParams}`, { signal: params.signal });
  return parseApiJson(res, "Failed to fetch coding agent conversations");
}

export interface CodingAgentConversationFilters {
  sources: string[];
  projects: { name: string; count: number }[];
  unassigned: number;
}

export async function fetchCodingAgentConversationFilters(signal: AbortSignal): Promise<CodingAgentConversationFilters> {
  const res = await apiFetch(`${API_BASE}/api/coding/conversations/filters`, { signal });
  return parseApiJson(res, "Failed to fetch coding agent conversation filters");
}

export interface ConversationResponse {
  t3ThreadUrl?: string;
  title: string;
  events: TimelineEvent[];
  attachments?: Record<string, Attachment[]>;
  /** Each call's recordings, keyed by call event id. */
  callRecordings?: Record<string, TimelineEvent[]>;
  nextCursor: string | null;
  participants?: Record<string, EventParticipant>;
  server: ConversationServerBreadcrumb | null;
}

export interface ConversationAroundResponse {
  t3ThreadUrl?: string;
  title: string;
  targetIndex: number;
  events: TimelineEvent[];
  attachments?: Record<string, Attachment[]>;
  /** Each call's recordings, keyed by call event id. */
  callRecordings?: Record<string, TimelineEvent[]>;
  hasBefore: boolean;
  hasAfter: boolean;
  beforeCursor: string | null;
  afterCursor: string | null;
  participants?: Record<string, EventParticipant>;
  server: ConversationServerBreadcrumb | null;
}

export interface ConversationServerBreadcrumb {
  source: "discord";
  id: string;
  name: string | null;
}

export function createTimelineEventCursor(event: Pick<TimelineEvent, "timestamp" | "id">): string | null {
  if (!event.timestamp) return null;
  const timestamp = event.timestamp instanceof Date ? event.timestamp.toISOString() : event.timestamp;
  return `${timestamp}_${event.id}`;
}

export interface ConversationTitleHistory {
  title: string;
  firstSeen: string;
  lastSeen: string;
  messageCount: number;
}

export interface ConversationModelUsage {
  model: string;
  messages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null; // null = model has no published API pricing
}

export interface ConversationTokenUsage {
  assistantMessages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCostUsd: number | null;
  byModel: ConversationModelUsage[];
}

export interface ConversationStats {
  totalMessages: number;
  firstMessage: string | null;
  lastMessage: string | null;
  firstEventId: number | null;
  lastEventId: number | null;
  participants: { identifier: string; name: string; contactId: number | null; avatarUrl: string | null; count: number }[];
  attachmentCount: number;
  activityByMonth: { month: string; count: number }[];
  titles: ConversationTitleHistory[];
  tokenUsage: ConversationTokenUsage | null;
}

export interface ConversationParams {
  conversationId: string;
  source: string;
  sourceAccount?: string;
  limit?: number;
  cursor?: string;
  order?: "asc" | "desc";
  signal: AbortSignal;
}

export async function fetchConversation(options: ConversationParams): Promise<ConversationResponse> {
  const params = new URLSearchParams();
  params.set("conversationId", options.conversationId);
  params.set("source", options.source);
  if (options.sourceAccount) params.set("sourceAccount", options.sourceAccount);
  if (options.limit) params.set("limit", String(options.limit));
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.order) params.set("order", options.order);
  const res = await apiFetch(`${API_BASE}/api/conversation?${params}`, {
    signal: options.signal,
  });
  return parseApiJson(res, "Failed to fetch conversation");
}

export interface PersonConversationParams {
  /** `contact:<id>`. */
  key: string;
  limit: number;
  cursor?: string;
  order: "asc" | "desc";
  signal: AbortSignal;
}

/** A page of a person's one-to-one conversations from several sources, merged. */
export async function fetchPersonConversation(options: PersonConversationParams): Promise<ConversationResponse> {
  const params = new URLSearchParams({ key: options.key, limit: String(options.limit), order: options.order });
  if (options.cursor) params.set("cursor", options.cursor);
  const res = await apiFetch(`${API_BASE}/api/person-conversation?${params}`, { signal: options.signal });
  return parseApiJson(res, "Failed to fetch conversation");
}

export interface ConversationAroundParams {
  conversationId: string;
  source: string;
  sourceAccount?: string;
  eventId: number;
  before?: number;
  after?: number;
  signal: AbortSignal;
}

export async function fetchConversationAround(options: ConversationAroundParams): Promise<ConversationAroundResponse> {
  const params = new URLSearchParams();
  params.set("conversationId", options.conversationId);
  params.set("source", options.source);
  if (options.sourceAccount) params.set("sourceAccount", options.sourceAccount);
  params.set("eventId", String(options.eventId));
  if (options.before) params.set("before", String(options.before));
  if (options.after) params.set("after", String(options.after));
  const res = await apiFetch(`${API_BASE}/api/conversation/around?${params}`, {
    signal: options.signal,
  });
  return parseApiJson(res, "Failed to fetch conversation window");
}

export async function fetchConversationStats(options: {
  conversationId: string;
  source: string;
  sourceAccount?: string;
  signal: AbortSignal;
}): Promise<ConversationStats> {
  const params = new URLSearchParams();
  params.set("conversationId", options.conversationId);
  params.set("source", options.source);
  if (options.sourceAccount) params.set("sourceAccount", options.sourceAccount);
  const res = await apiFetch(`${API_BASE}/api/conversation/stats?${params}`, {
    signal: options.signal,
  });
  return parseApiJson(res, "Failed to fetch conversation stats");
}

/** Whether the server can refresh this one conversation (see src/sync/refresh.ts). */
export interface ConversationRefreshCheck {
  refreshable: boolean;
  reason?: string;
}

export async function fetchConversationRefresh(options: {
  conversationId: string;
  source: string;
  signal: AbortSignal;
}): Promise<ConversationRefreshCheck> {
  const params = new URLSearchParams({ conversationId: options.conversationId, source: options.source });
  const res = await apiFetch(`${API_BASE}/api/conversation/refresh?${params}`, { signal: options.signal });
  return parseApiJson(res, "Failed to check whether this conversation can be refreshed");
}

/** Queue a refresh of one conversation, or join the one already queued or running. */
export async function refreshConversation(source: string, conversationId: string): Promise<{ jobId: number; joined: boolean }> {
  const res = await apiFetch(`${API_BASE}/api/conversation/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source, conversationId }),
  });
  return parseApiJson(res, "Failed to refresh this conversation");
}

export interface ConversationRangeExportResponse {
  text: string;
  eventCount: number;
  tokenCount: number;
  range: {
    startEventId: number;
    endEventId: number;
    requestedStartEventId: number;
    requestedEndEventId: number;
    source: string;
    sourceAccount: string | null;
    conversationId: string | null;
    title: string | null;
    startTimestamp: string | null;
    endTimestamp: string | null;
  };
}

export interface ConversationRangeExportRequest {
  startEventId: number;
  endEventId: number;
  format?: Partial<ConversationRangeExportFormat>;
}

export function resolveConversationRangeExportRequest(
  options: ConversationRangeExportRequest,
): ConversationRangeExportRequest {
  const timeZone = options.format?.timeZone ?? getBrowserTimeZone();
  if (!timeZone) return options;
  return {
    ...options,
    format: { ...options.format, timeZone },
  };
}

export async function exportConversationRange(
  options: ConversationRangeExportRequest,
  signal: AbortSignal,
): Promise<ConversationRangeExportResponse> {
  const request = resolveConversationRangeExportRequest(options);
  const res = await apiFetch(`${API_BASE}/api/conversation/export-range`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });
  return parseApiJson(res, "Failed to export conversation range");
}

function getBrowserTimeZone(): string | undefined {
  if (typeof Intl === "undefined" || typeof Intl.DateTimeFormat !== "function") return undefined;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone || undefined;
}

// ============================================================================
// Discord Servers API
// ============================================================================

export async function discordBackfill(command: BackfillCommand, signal: AbortSignal): Promise<BackfillResponse> {
  const response = await apiFetch(API_BASE + BACKFILL_PATH, {
    method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(command),
  });
  return parseApiJson(response, "Could not reach Discord maintenance.");
}

export type {
  DiscordLeaderboardPeriod,
  DiscordServerLeaderboard,
  DiscordServerParticipant,
} from "@platforms/discord/shared/servers";

export interface DiscordServerSummary {
  guildId: string;
  name: string;
  /** Discord CDN URL for the guild icon, or null when the guild has no icon. */
  iconUrl: string | null;
  channelCount: number;
  messageCount: number;
  firstMessage: string | null;
  lastMessage: string | null;
}

export interface DiscordServerChannel {
  conversationId: string;
  name: string;
  /** Full conversation title. */
  title: string;
  lastEventId: number;
  isThread: boolean;
  messageCount: number;
  lastMessage: string | null;
}

export interface DiscordServerCategory {
  name: string | null;
  channels: DiscordServerChannel[];
  messageCount: number;
}

export interface DiscordServerEmoji {
  emojiId: string;
  name: string;
  animated: boolean;
  imageUrl: string;
}

export interface DiscordServerEmojiUploader {
  uploaderId: string | null;
  identifier: string | null;
  name: string;
  contactId: number | null;
  avatarUrl: string | null;
  count: number;
  emojis: DiscordServerEmoji[];
}

export interface DiscordServerDetail {
  guildId: string;
  name: string;
  /** Discord CDN URL for the guild icon, or null when the guild has no icon. */
  iconUrl: string | null;
  channelCount: number;
  messageCount: number;
  firstMessage: string | null;
  lastMessage: string | null;
  categories: DiscordServerCategory[];
  activityByMonth: { month: string; count: number }[];
  emojiCount: number;
  emojiUploaders: DiscordServerEmojiUploader[];
}

export async function fetchDiscordServers(signal: AbortSignal): Promise<{ servers: DiscordServerSummary[] }> {
  const res = await apiFetch(`${API_BASE}/api/discord/servers`, { signal });
  return parseApiJson(res, "Failed to fetch Discord servers");
}

/** Null when there is no such server. */
export async function fetchDiscordServer(guildId: string): Promise<DiscordServerDetail | null> {
  const res = await apiFetch(`${API_BASE}/api/discord/servers/${encodeURIComponent(guildId)}`);
  if (res.status === 404) return null;
  return parseApiJson(res, "Failed to fetch Discord server");
}

export async function fetchDiscordServerLeaderboard(
  guildId: string,
  period: DiscordLeaderboardPeriod,
  signal: AbortSignal,
): Promise<DiscordServerLeaderboard> {
  const params = new URLSearchParams({ period });
  const res = await apiFetch(
    `${API_BASE}/api/discord/servers/${encodeURIComponent(guildId)}/leaderboard?${params}`,
    { signal },
  );
  return parseApiJson(res, "Failed to fetch Discord server leaderboard");
}

// ============================================================================
// Contact API
// ============================================================================

export async function fetchContacts(options: {
  includeHidden?: boolean;
  signal: AbortSignal;
}): Promise<ContactWithStats[]> {
  const params = new URLSearchParams();
  if (options?.includeHidden) params.set("includeHidden", "true");
  const res = await apiFetch(`${API_BASE}/api/contacts?${params}`, { signal: options?.signal });
  const data = await parseApiJson<{ contacts: ContactWithStats[] }>(
    res,
    "Failed to fetch contacts",
  );
  return data.contacts;
}

/** Null when there is no such contact. */
export async function fetchContact(id: number, signal: AbortSignal): Promise<{
  contact: Contact;
  identities: ContactIdentity[];
  avatarUrl: string | null;
  memories: ContactMemory[];
  /** Live memory notes linked to the contact. */
  memoryNoteCount: number;
} | null> {
  const res = await apiFetch(`${API_BASE}/api/contacts/${id}`, { signal });
  if (res.status === 404) return null;
  return parseApiJson(res, "Failed to fetch contact");
}

export async function fetchContactPhotos(id: number, signal: AbortSignal) {
  const res = await apiFetch(`${API_BASE}/api/contacts/${id}/photos`, { signal });
  return parseApiJson<{ photos: ContactPhotoSummary[] }>(res, "Could not load photo history");
}

export async function editRecordingContacts(id: number, edit: RecordingContactEdit): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/recordings/${id}/contacts`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(edit),
  });
  await parseApiJson(res, "Could not update recording contacts");
}

export async function createContact(displayName: string, notes?: string): Promise<Contact> {
  const res = await apiFetch(`${API_BASE}/api/contacts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName, notes }),
  });
  return (await parseApiJson<{ contact: Contact }>(res, "Failed to create contact")).contact;
}

export async function updateContact(
  id: number,
  updates: {
    displayName?: string;
    notes?: string;
    hidden?: boolean;
    dateOfBirth?: string | null;
    isSelf?: boolean;
  }
): Promise<Contact> {
  const res = await apiFetch(`${API_BASE}/api/contacts/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  const data = await parseApiJson<{ contact: Contact }>(res, "Failed to update contact");
  return data.contact;
}

/** What the owner chose for a contact's linked memory notes, with the count they were shown. */
export interface ContactNotesChoice {
  notes: "keep" | "delete";
  count: number;
}

/**
 * Delete a contact; null when deleted. A contact with linked memory notes is
 * deleted only with a choice whose count is still current; otherwise the
 * current count comes back, to choose again.
 */
export async function deleteContact(id: number, choice?: ContactNotesChoice): Promise<{ memoryNoteCount: number } | null> {
  const params = choice ? `?${new URLSearchParams({ notes: choice.notes, count: String(choice.count) })}` : "";
  const res = await apiFetch(`${API_BASE}/api/contacts/${id}${params}`, { method: "DELETE" });
  try {
    await parseApiJson(res, "Failed to delete contact");
    return null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && typeof error.body.memoryNoteCount === "number") {
      return { memoryNoteCount: error.body.memoryNoteCount };
    }
    throw error;
  }
}

export async function createContactMemory(contactId: number, content: string): Promise<ContactMemory> {
  const res = await apiFetch(`${API_BASE}/api/contacts/${contactId}/memories`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  return (await parseApiJson<{ memory: ContactMemory }>(res, "Failed to add memory")).memory;
}

export async function deleteContactMemory(contactId: number, memoryId: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/contacts/${contactId}/memories/${memoryId}`, { method: "DELETE" });
  await parseApiJson(res, "Failed to delete memory");
}

export async function linkIdentity(identifier: string, contactId: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/identities/${encodeURIComponent(identifier)}/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contactId }),
  });
  await parseApiJson(res, "Failed to link identity");
}

export interface BatchLinkResult {
  success: boolean;
  linked: number;
  errors: Array<{ identifier: string; error: string }>;
}

export async function batchLinkIdentities(
  links: Array<{ identifier: string; contactId: number }>
): Promise<BatchLinkResult> {
  const res = await apiFetch(`${API_BASE}/api/identities/batch-link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ links }),
  });
  return parseApiJson(res, "Failed to batch link identities");
}

export async function unlinkIdentity(identifier: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/identities/${encodeURIComponent(identifier)}/unlink`, {
    method: "POST",
  });
  await parseApiJson(res, "Failed to unlink identity");
}

export async function fetchUnlinkedIdentities(options: {
  platform?: string;
  limit?: number;
  signal: AbortSignal;
}): Promise<UnlinkedIdentity[]> {
  const params = new URLSearchParams();
  if (options?.platform) params.set("platform", options.platform);
  if (options?.limit) params.set("limit", String(options.limit));
  const res = await apiFetch(`${API_BASE}/api/identities/unlinked?${params}`, { signal: options?.signal });
  return (await parseApiJson<{ identities: UnlinkedIdentity[] }>(res, "Failed to fetch unlinked people")).identities;
}

export async function fetchUnlinkedCount(): Promise<number> {
  const res = await apiFetch(`${API_BASE}/api/identities/unlinked/count`);
  return (await parseApiJson<{ count: number }>(res, "Failed to count unlinked people")).count;
}

export async function fetchContactsCount(): Promise<number> {
  const res = await apiFetch(`${API_BASE}/api/contacts/count`);
  return (await parseApiJson<{ count: number }>(res, "Failed to count contacts")).count;
}

export async function resolveContact(alias: string, source?: string): Promise<Contact | null> {
  const params = new URLSearchParams({ alias });
  if (source) params.set("source", source);
  const res = await apiFetch(`${API_BASE}/api/contacts/resolve?${params}`);
  return (await parseApiJson<{ contact: Contact | null }>(res, "Failed to look up contact")).contact;
}

export async function fetchIdentityEvents(
  identifier: string,
  platform: string,
  options: { limit?: number; cursor?: string; signal: AbortSignal }
): Promise<{ events: TimelineEvent[]; count: number; nextCursor: string | null }> {
  const params = new URLSearchParams({ identifier, platform });
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.cursor) params.set("cursor", options.cursor);
  const res = await apiFetch(`${API_BASE}/api/identities/events?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch events for this person");
}

export async function fetchContactEvents(
  contactId: number,
  options?: {
    source?: string;
    type?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
    cursor?: string;
    signal: AbortSignal;
  }
): Promise<{ events: TimelineEvent[]; count: number; nextCursor: string | null }> {
  const params = new URLSearchParams();
  if (options?.source) params.set("source", options.source);
  if (options?.type) params.set("type", options.type);
  if (options?.startDate) params.set("startDate", options.startDate);
  if (options?.endDate) params.set("endDate", options.endDate);
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.cursor) params.set("cursor", options.cursor);
  const res = await apiFetch(`${API_BASE}/api/contacts/${contactId}/events?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch contact events");
}

// Contact Spotify summary API
export interface ContactSpotifySummary {
  totalListens: number;
  firstListen: string | null;
  lastListen: string | null;
  topArtists: Array<{ name: string; listenCount: number }>;
  topTracks: Array<{ name: string; artist: string; listenCount: number }>;
}

export async function fetchContactSpotifySummary(
  contactId: number,
  signal: AbortSignal,
): Promise<{ summary: ContactSpotifySummary | null }> {
  const res = await apiFetch(`${API_BASE}/api/contacts/${contactId}/spotify-summary`, { signal });
  return parseApiJson(res, "Failed to fetch Spotify activity");
}

// Contact conversations API
export interface ContactConversation {
  source: string;
  sourceAccount: string | null;
  conversationId: string;
  title: string;
  messageCount: number;
  firstMessage: string | null;
  lastMessage: string | null;
}

export async function fetchContactConversations(
  contactId: number,
  signal: AbortSignal,
): Promise<{ conversations: ContactConversation[] }> {
  const res = await apiFetch(`${API_BASE}/api/contacts/${contactId}/conversations`, { signal });
  return parseApiJson(res, "Failed to fetch conversations");
}

// Contact suggestions API
export interface ContactSuggestion {
  alias: string;
  source: string;
  normalized: string;
  matched_alias: string;
  matched_source: string;
}

export async function fetchContactSuggestions(
  contactId: number,
  signal: AbortSignal,
): Promise<{ suggestions: ContactSuggestion[]; count: number }> {
  const res = await apiFetch(`${API_BASE}/api/contacts/${contactId}/suggestions`, { signal });
  return parseApiJson(res, "Failed to fetch suggested identities");
}

export interface SuggestedContactForIdentity {
  contactId: number;
  contactName: string;
  matchedIdentity: string;
  normalized: string;
}

export async function fetchSuggestedContactsForIdentity(
  identifier: string,
  signal: AbortSignal,
): Promise<{ suggestions: SuggestedContactForIdentity[] }> {
  const res = await apiFetch(
    `${API_BASE}/api/identities/${encodeURIComponent(identifier)}/suggested-contacts`,
    { signal },
  );
  return parseApiJson(res, "Failed to fetch suggested contacts");
}

export async function fetchLinkSuggestions(
  limit: number | undefined,
  signal: AbortSignal,
): Promise<{ suggestions: LinkSuggestion[] }> {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set("limit", String(limit));
  const res = await apiFetch(
    `${API_BASE}/api/identities/link-suggestions${params.toString() ? `?${params}` : ""}`,
    { signal },
  );
  return parseApiJson(res, "Failed to fetch link suggestions");
}

// ============================================================================
// Manual Events API
// ============================================================================

export interface ManualEventInput {
  timestamp: string;
  title: string;
  content?: string;
  /** Contact IDs */
  people?: number[];
  /** Origin tracking - defaults to 'user' for UI-created events */
  source_account?: string;
  /** Additional metadata stored in raw_data.origin */
  origin?: Record<string, unknown>;
}

export async function createManualEvent(input: ManualEventInput): Promise<TimelineEvent> {
  const res = await apiFetch(`${API_BASE}/api/events/manual`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await parseApiJson<{ event: TimelineEvent }>(res, "Failed to create event")).event;
}

export async function updateManualEvent(
  id: number,
  input: Partial<{ [K in keyof Omit<ManualEventInput, "source_account" | "origin">]: ManualEventInput[K] | null }>
): Promise<TimelineEvent> {
  const res = await apiFetch(`${API_BASE}/api/events/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await parseApiJson<{ event: TimelineEvent }>(res, "Failed to update event")).event;
}

export async function deleteManualEvent(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/events/${id}`, {
    method: "DELETE",
  });
  await parseApiJson(res, "Failed to delete event");
}

/**
 * Fetch a single event by id. Returns null on 404, throws on other errors.
 */
export async function fetchEvent(id: number): Promise<TimelineEvent | null> {
  const res = await apiFetch(`${API_BASE}/api/events/${id}`);
  if (res.status === 404) return null;
  return (await parseApiJson<{ event: TimelineEvent }>(res, "Failed to fetch event")).event;
}

// ============================================================================
// Journal API
// ============================================================================

export interface JournalQuestion {
  question: string;
  category: string;
  group_ids?: string[];
  answered?: boolean;
  answer?: string;
  event_id?: number;
}

export interface ContextGroup {
  id: string;
  source: string;
  label: string;
  summary: string;
  eventCount: number;
  timeRange: { start: string | null; end: string | null };
  participants?: string[];
}

export interface JournalState {
  date: string;
  questions: JournalQuestion[];
  contextGroups: Record<string, ContextGroup>;
  reflection: { content: string; event_id: number } | null;
  cached: boolean;
}

export async function fetchJournalState(
  date: string,
  model: string | undefined,
  signal: AbortSignal,
): Promise<JournalState> {
  const params = new URLSearchParams();
  if (model) params.set("model", model);
  const res = await apiFetch(`${API_BASE}/api/journal/${date}?${params}`, { signal });
  return parseApiJson(res, "Failed to load journal");
}

export async function saveJournalAnswer(
  date: string,
  question: string,
  answer: string,
  questionIndex: number,
  questionCategory: string,
  model?: string,
  groupIds?: string[],
  eventId?: number,
): Promise<{ event: TimelineEvent }> {
  const res = await apiFetch(`${API_BASE}/api/journal/${date}/answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      question,
      answer,
      question_index: questionIndex,
      question_category: questionCategory,
      model,
      group_ids: groupIds,
      event_id: eventId,
    }),
  });
  return parseApiJson(res, "Failed to save answer");
}

export async function saveJournalReflection(
  date: string,
  answer: string,
  model?: string,
): Promise<{ event: TimelineEvent }> {
  const res = await apiFetch(`${API_BASE}/api/journal/${date}/answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "journal:reflection",
      question: "Daily Reflection",
      answer,
      question_index: -1,
      question_category: "reflection",
      model,
    }),
  });
  return parseApiJson(res, "Failed to save reflection");
}

// ============================================================================
// Transport Events API
// ============================================================================

export interface TransportLocation {
  name?: string;
  code?: string;
}

export interface TransportEventInput {
  mode: string;
  origin: TransportLocation;
  destination: TransportLocation;
  departure: string;
  arrival?: string | null;
  service?: string | null;
  operator?: string | null;
  people?: number[] | null;
  notes?: string | null;
}

export async function createTransportEvent(input: TransportEventInput): Promise<TimelineEvent> {
  const res = await apiFetch(`${API_BASE}/api/events/transport`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await parseApiJson<{ event: TimelineEvent }>(res, "Failed to create transport event")).event;
}

export async function updateTransportEvent(
  id: number,
  input: Partial<TransportEventInput>,
): Promise<TimelineEvent> {
  const res = await apiFetch(`${API_BASE}/api/events/transport/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await parseApiJson<{ event: TimelineEvent }>(res, "Failed to update transport event")).event;
}

// Skipped identities API
export async function fetchSkippedIdentities(signal: AbortSignal): Promise<SkippedIdentity[]> {
  const res = await apiFetch(`${API_BASE}/api/identities/skipped`, { signal });
  return (await parseApiJson<{ identities: SkippedIdentity[] }>(res, "Failed to fetch skipped people")).identities;
}

export async function fetchSkippedCount(): Promise<number> {
  const res = await apiFetch(`${API_BASE}/api/identities/skipped/count`);
  return (await parseApiJson<{ count: number }>(res, "Failed to count skipped people")).count;
}

export async function skipIdentityApi(identifier: string, platform: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/identities/skip`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identifier, platform }),
  });
  await parseApiJson(res, "Failed to skip this person");
}

export async function unskipIdentityApi(identifier: string, platform: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/identities/unskip`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identifier, platform }),
  });
  await parseApiJson(res, "Failed to restore this person");
}

export async function refreshCache(): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/cache/refresh`, {
    method: "POST",
  });
  await parseApiJson(res, "Failed to refresh");
}

// Attachments API
export interface Attachment {
  id: number;
  event_id: number;
  source: string;
  source_id: string | null;
  filename: string | null;
  mime_type: string | null;
  file_size: number | null;
  storage_path: string | null;
  status: AttachmentStatus;
  width: number | null;
  height: number | null;
  thumbhash: string | null;
  description: string | null;
}

export async function fetchEventAttachments(eventId: number): Promise<Attachment[]> {
  const res = await apiFetch(`${API_BASE}/api/events/${eventId}/attachments`);
  return (await parseApiJson<{ attachments: Attachment[] }>(res, "Failed to fetch attachments")).attachments;
}

export interface ConversationMediaAttachment extends Attachment {
  file_size: number | null;
  duration_ms: number | null;
  timestamp: string;
}

export interface ConversationMediaParams {
  conversationId: string;
  source: string;
  sourceAccount?: string;
  mime?: string;
  limit?: number;
  cursor?: string;
  signal: AbortSignal;
}

export interface ConversationMediaResponse {
  attachments: ConversationMediaAttachment[];
  nextCursor: string | null;
}

export async function fetchConversationMedia(params: ConversationMediaParams): Promise<ConversationMediaResponse> {
  const searchParams = new URLSearchParams();
  searchParams.set("conversationId", params.conversationId);
  searchParams.set("source", params.source);
  if (params.sourceAccount) searchParams.set("sourceAccount", params.sourceAccount);
  if (params.mime) searchParams.set("mime", params.mime);
  if (params.limit) searchParams.set("limit", String(params.limit));
  if (params.cursor) searchParams.set("cursor", params.cursor);
  const res = await apiFetch(`${API_BASE}/api/conversation/media?${searchParams}`, {
    signal: params.signal,
  });
  return parseApiJson(res, "Failed to fetch conversation media");
}

// Global attachments browser API
export interface AttachmentsListParams {
  limit?: number;
  cursor?: string;
  mime?: "image" | "video" | "audio";
  source?: string;
  excludeSources?: readonly string[];
  described?: boolean;
  status?: AttachmentStatus;
  signal: AbortSignal;
}

export async function fetchAttachments(params: AttachmentsListParams): Promise<AttachmentsListResponse> {
  const searchParams = new URLSearchParams();
  if (params.limit) searchParams.set("limit", String(params.limit));
  if (params.cursor) searchParams.set("cursor", params.cursor);
  if (params.mime) searchParams.set("mime", params.mime);
  if (params.source) searchParams.set("source", params.source);
  if (params.excludeSources) searchParams.set("exclude_sources", params.excludeSources.join(","));
  if (params.described !== undefined) searchParams.set("described", String(params.described));
  if (params.status) searchParams.set("status", params.status);
  const res = await apiFetch(`${API_BASE}/api/attachments?${searchParams}`, {
    signal: params.signal,
  });
  return parseApiJson(res, "Failed to fetch attachments");
}

export async function fetchAttachmentsStats(signal: AbortSignal): Promise<AttachmentsStats> {
  const res = await apiFetch(`${API_BASE}/api/attachments/stats`, { signal });
  return parseApiJson(res, "Failed to fetch attachment stats");
}

export async function fetchAttachmentDescriptionHistory(
  signal: AbortSignal,
): Promise<AttachmentDescriptionHistoryResponse> {
  const res = await apiFetch(`${API_BASE}/api/attachments/description-history`, { signal });
  return parseApiJson(res, "Failed to fetch attachment description history");
}

export async function fetchAttachmentDetail(id: number, signal: AbortSignal): Promise<AttachmentDetail> {
  const res = await apiFetch(`${API_BASE}/api/attachments/${id}`, { signal });
  return parseApiJson(res, "Failed to fetch attachment");
}

export async function describeAttachment(
  id: number,
  body: DescribeAttachmentRequest,
): Promise<DescribeAttachmentResponse> {
  const res = await apiFetch(`${API_BASE}/api/attachments/${id}/describe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return parseApiJson(res, "Failed to generate description");
}

export async function retryAttachmentDescriptions(): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/attachments/description-failures/retry`, { method: "POST" });
  await parseApiJson(res, "Failed to retry image descriptions");
}

// WakaTime / Coding Activity API
export interface WakaTimeStats {
  totalDuration: number;
  sessionCount: number;
  avgSessionDuration: number;
  dateRange: { start: string | null; end: string | null };
  byProject: Array<{ name: string; duration: number; sessionCount: number }>;
  byLanguage: Array<{ name: string; duration: number }>;
  byBranch: Array<{ name: string; duration: number }>;
  byDay: Array<{ date: string; duration: number }>;
}

export type WakaTimePreset = "today" | "yesterday" | "7d" | "30d" | "year" | "all";

export interface WakaTimeProjectStats {
  project: {
    name: string;
    totalDuration: number;
    sessionCount: number;
    firstActivity: string | null;
    lastActivity: string | null;
  };
  byLanguage: Array<{ name: string; duration: number }>;
  byBranch: Array<{ name: string; duration: number }>;
  byDay: Array<{ date: string; duration: number }>;
  activityByMonth: Array<{ month: string; duration: number }>;
}

export async function fetchWakaTimeStats(options: {
  startDate?: string;
  endDate?: string;
  preset?: WakaTimePreset;
  signal: AbortSignal;
}): Promise<WakaTimeStats> {
  const params = new URLSearchParams();
  if (options?.startDate) params.set("startDate", options.startDate);
  if (options?.endDate) params.set("endDate", options.endDate);
  if (options?.preset) params.set("preset", options.preset);
  const res = await apiFetch(`${API_BASE}/api/wakatime/stats?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch WakaTime stats");
}

export async function fetchWakaTimeProject(
  name: string,
  options: { startDate?: string; endDate?: string; signal: AbortSignal }
): Promise<WakaTimeProjectStats | { error: string }> {
  const params = new URLSearchParams();
  if (options?.startDate) params.set("startDate", options.startDate);
  if (options?.endDate) params.set("endDate", options.endDate);
  const res = await apiFetch(`${API_BASE}/api/wakatime/projects/${encodeURIComponent(name)}?${params}`, { signal: options?.signal });
  try {
    return await parseApiJson<WakaTimeProjectStats>(res, "Failed to fetch WakaTime project");
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && typeof error.body.error === "string") {
      return { error: error.body.error };
    }
    throw error;
  }
}

export async function fetchWakaTimeProjectSessions(
  name: string,
  options: {
    startDate?: string;
    endDate?: string;
    limit?: number;
    cursor?: string;
    order?: "asc" | "desc";
    signal: AbortSignal;
  }
): Promise<{ sessions: TimelineEvent[]; count: number; nextCursor: string | null }> {
  const params = new URLSearchParams();
  if (options?.startDate) params.set("startDate", options.startDate);
  if (options?.endDate) params.set("endDate", options.endDate);
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.cursor) params.set("cursor", options.cursor);
  if (options?.order) params.set("order", options.order);
  const res = await apiFetch(`${API_BASE}/api/wakatime/projects/${encodeURIComponent(name)}/sessions?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch WakaTime project sessions");
}

export interface CodingProject {
  name: string;
  primaryLanguage: string | null;
  totalDuration: number;
  sessionCount: number;
  conversationCount: number;
  messageCount: number;
  aiSources: string[];
  firstActivity: string | null;
  lastActivity: string | null;
}

export async function fetchCodingProjects(options: {
  search?: string;
  limit?: number;
  signal: AbortSignal;
}): Promise<{ projects: CodingProject[] }> {
  const params = new URLSearchParams();
  if (options?.search) params.set("search", options.search);
  if (options?.limit) params.set("limit", String(options.limit));
  const res = await apiFetch(`${API_BASE}/api/coding/projects?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch coding projects");
}

export async function fetchCodingProjectIcons(options: {
  signal: AbortSignal;
}): Promise<{ icons: Record<string, T3ProjectIcon> }> {
  const res = await apiFetch(`${API_BASE}/api/coding/project-icons`, { signal: options.signal });
  return parseApiJson(res, "Failed to fetch coding project icons");
}

export interface CodingProjectConversation {
  source: string;
  sourceAccount: string | null;
  conversationId: string | null;
  title: string;
  messageCount: number;
  firstMessage: string | null;
  lastMessage: string | null;
  lastEventId: number;
}

export async function fetchCodingProjectConversations(
  name: string,
  options: { limit?: number; offset?: number; signal: AbortSignal }
): Promise<{ conversations: CodingProjectConversation[]; total: number }> {
  const params = new URLSearchParams();
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.offset) params.set("offset", String(options.offset));
  const res = await apiFetch(`${API_BASE}/api/coding/projects/${encodeURIComponent(name)}/conversations?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch coding project conversations");
}

// Map API helpers
export interface MapEvent {
  id: number;
  latitude: number;
  longitude: number;
  location_name: string | null;
  title: string | null;
  type: string;
  source: string;
  timestamp: string;
}

export const MAP_PIN_TYPES = ["location:visit", "location:transit", "transaction", "activity"];

export async function fetchMapEventsForDay(
  date: string,
  signal: AbortSignal,
): Promise<{ events: MapEvent[]; count: number }> {
  const params = new URLSearchParams({ types: MAP_PIN_TYPES.join(",") });
  const res = await apiFetch(`${API_BASE}/api/map/day/${date}?${params}`, { signal });
  return parseApiJson(res, "Failed to fetch map pins");
}

// Search params type for the search API
export interface SearchParams {
  text?: string;
  source?: string;
  type?: string;
  startDate?: string;
  endDate?: string;
  chat?: string;
  contact?: string;
  location?: string;
  from?: string;
  sort?: string;
}

// Search results type
export interface SearchResult {
  events: TimelineEvent[];
  count: number;
  nextCursor: string | null;
}

// Fetch search results with parsed query and optional cursor
export async function fetchSearch(
  parsed: SearchParams,
  cursor: string | undefined,
  options: { includeNoisySources?: boolean; limit?: number; signal: AbortSignal }
): Promise<SearchResult> {
  const queryParams: Record<string, string | undefined> = {
    limit: String(options.limit ?? 50),
    cursor,
    // An empty exclude_sources overrides the server's default noisy-source
    // excludes; leaving it unset keeps them applied.
    exclude_sources: options?.includeNoisySources ? "" : undefined,
  };

  if (parsed.text) queryParams.q = parsed.text;
  if (parsed.source) queryParams.source = parsed.source;
  if (parsed.type) queryParams.type = parsed.type;
  if (parsed.startDate) queryParams.startDate = parsed.startDate;
  if (parsed.endDate) queryParams.endDate = parsed.endDate;
  if (parsed.chat) queryParams.chat = parsed.chat;
  if (parsed.sort) queryParams.sort = parsed.sort;

  // Handle contact filter - fetch from contact events endpoint
  if (parsed.contact !== undefined) {
    const contactId = parseContactFilterId(parsed.contact);
    if (contactId === undefined) {
      throw new Error(INVALID_CONTACT_FILTER_MESSAGE);
    }
    const res = await apiFetch(`${API_BASE}/api/contacts/${contactId}/events?${new URLSearchParams({
      limit: "50",
      ...(parsed.text && { q: parsed.text }),
      ...(parsed.source && { source: parsed.source }),
      ...(parsed.type && { type: parsed.type }),
      ...(parsed.startDate && { startDate: parsed.startDate }),
      ...(parsed.endDate && { endDate: parsed.endDate }),
      ...(parsed.chat && { chat: parsed.chat }),
      ...(parsed.sort && { sort: parsed.sort }),
      ...(cursor && { cursor }),
    })}`, { signal: options?.signal });
    const data = await parseApiJson<Partial<SearchResult>>(res, "Search failed");
    return {
      events: data.events ?? [],
      count: data.count ?? 0,
      nextCursor: data.nextCursor ?? null,
    };
  }

  if (parsed.location) {
    const res = await apiFetch(`${API_BASE}/api/location?${new URLSearchParams({
      name: parsed.location,
      limit: "100",
    })}`, { signal: options?.signal });
    const data = await parseApiJson<Partial<SearchResult>>(res, "Search failed");
    return { events: data.events ?? [], count: data.count ?? 0, nextCursor: null };
  }

  if (parsed.from) {
    queryParams.q = queryParams.q ? `${queryParams.q} ${parsed.from}` : parsed.from;
  }

  const hasFilters = Object.entries(queryParams).some(
    ([k, v]) => v !== undefined && k !== "limit" && k !== "cursor" && k !== "exclude_sources"
  );

  if (!hasFilters) {
    const res = await apiFetch(`${API_BASE}/api/recent?${new URLSearchParams(
      Object.fromEntries(Object.entries(queryParams).filter(([_, v]) => v !== undefined)) as Record<string, string>
    )}`, { signal: options?.signal });
    const data = await parseApiJson<Partial<SearchResult>>(res, "Search failed");
    return {
      events: data.events ?? [],
      count: data.count ?? 0,
      nextCursor: data.nextCursor ?? null,
    };
  }

  const res = await apiFetch(`${API_BASE}/api/search?${new URLSearchParams(
    Object.fromEntries(Object.entries(queryParams).filter(([_, v]) => v !== undefined)) as Record<string, string>
  )}`, { signal: options?.signal });
  const data = await parseApiJson<Partial<SearchResult>>(res, "Search failed");
  return {
    events: data.events ?? [],
    count: data.count ?? 0,
    nextCursor: data.nextCursor ?? null,
  };
}

// ============================================================================
// Retrieval eval API
// ============================================================================

export interface EvalCase {
  id: number;
  name: string;
  category: string;
  notes: string | null;
  created_at: string;
}

export interface EvalCaseSummary extends EvalCase {
  query_count: number;
  expectation_count: number;
}

export interface EvalQuery {
  id: number;
  case_id: number;
  text: string;
}

export type EvalExpectationKind = "event" | "range" | "none";

export interface EvalExpectation {
  id: number;
  case_id: number;
  kind: EvalExpectationKind;
  grade: number;
  event_id: number | null;
  source: string | null;
  event_timestamp: string | null;
  conversation_id: string | null;
  start_timestamp: string | null;
  end_timestamp: string | null;
  note: string | null;
  created_at: string;
}

export interface EvalExpectationInput {
  kind: EvalExpectationKind;
  grade?: number;
  event_id?: number;
  source?: string;
  event_timestamp?: string;
  conversation_id?: string;
  start_timestamp?: string;
  end_timestamp?: string;
  note?: string;
}

export interface EvalCaseDetail extends EvalCase {
  queries: EvalQuery[];
  expectations: EvalExpectation[];
}

export async function fetchEvalCases(signal: AbortSignal): Promise<{ cases: EvalCaseSummary[] }> {
  const res = await apiFetch(`${API_BASE}/api/eval/cases`, { signal });
  return parseApiJson(res, "Failed to fetch eval cases");
}

export async function fetchEvalCase(id: number, signal: AbortSignal): Promise<{ case: EvalCaseDetail }> {
  const res = await apiFetch(`${API_BASE}/api/eval/cases/${id}`, { signal });
  return parseApiJson(res, "Failed to fetch eval case");
}

export async function createEvalCaseApi(input: {
  name: string;
  category: string;
  notes?: string;
  queries?: string[];
}): Promise<{ case: EvalCaseDetail }> {
  const res = await apiFetch(`${API_BASE}/api/eval/cases`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseApiJson(res, "Failed to create eval case");
}

export async function deleteEvalCaseApi(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/eval/cases/${id}`, { method: "DELETE" });
  await parseApiJson(res, "Failed to delete eval case");
}

export async function addEvalQueryApi(caseId: number, text: string): Promise<{ query: EvalQuery }> {
  const res = await apiFetch(`${API_BASE}/api/eval/cases/${caseId}/queries`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  return parseApiJson(res, "Failed to add query");
}

export async function deleteEvalQueryApi(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/eval/queries/${id}`, { method: "DELETE" });
  await parseApiJson(res, "Failed to delete query");
}

export async function addEvalExpectationApi(
  caseId: number,
  input: EvalExpectationInput
): Promise<{ expectation: EvalExpectation }> {
  const res = await apiFetch(`${API_BASE}/api/eval/cases/${caseId}/expectations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseApiJson(res, "Failed to add expectation");
}

export async function updateEvalExpectationApi(
  id: number,
  input: { grade?: number; note?: string | null }
): Promise<{ expectation: EvalExpectation }> {
  const res = await apiFetch(`${API_BASE}/api/eval/expectations/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseApiJson(res, "Failed to update expectation");
}

export async function deleteEvalExpectationApi(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/eval/expectations/${id}`, { method: "DELETE" });
  await parseApiJson(res, "Failed to delete expectation");
}

export async function saveJudgementApi(
  input: JudgementInput,
): Promise<{ judgement: { case_id: number; query_id: number; name: string } }> {
  const res = await apiFetch(`${API_BASE}/api/eval/judgements`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseApiJson(res, "Failed to save the judgement");
}

export async function fetchJudgementSummary(signal: AbortSignal): Promise<{ summary: JudgementSummary }> {
  const res = await apiFetch(`${API_BASE}/api/eval/judgements/summary`, { signal });
  return parseApiJson(res, "Failed to fetch the judged-search score");
}

/** A timeline event returned by semantic search, with its vector distance (lower = closer). */
export type SemanticSearchEvent = TimelineEvent & { distance?: number };

export async function fetchDiscordSearchContext(id: number, timeZone: string, signal: AbortSignal) {
  const res = await apiFetch(`${API_BASE}/api/discord/search-context/${id}?${new URLSearchParams({ timeZone })}`, { signal });
  return parseApiJson<{ messages: DiscordContextMessage[] }>(res, "Could not load Discord context");
}

export async function fetchSemanticSearch(params: {
  q: string;
  limit?: number;
  includeNoisySources?: boolean;
  signal: AbortSignal;
}): Promise<{ events: SemanticSearchEvent[]; count: number }> {
  const searchParams = new URLSearchParams({ q: params.q });
  if (params.limit !== undefined) searchParams.set("limit", String(params.limit));
  // An empty exclude_sources overrides the server's default noisy-source excludes.
  if (params.includeNoisySources) searchParams.set("exclude_sources", "");
  const res = await apiFetch(`${API_BASE}/api/search/semantic?${searchParams}`, { signal: params.signal });
  const data = await parseApiJson<{ events?: SemanticSearchEvent[]; count?: number }>(res, "Semantic search failed");
  return { events: data.events ?? [], count: data.count ?? 0 };
}

// ============================================================================
// Health API
// ============================================================================

export interface RollingBaselinePoint {
  date: string;
  lowerBound: number;
  upperBound: number;
}

export interface PreviousPeriodStats {
  sleep: { avgDuration: number; avgEfficiency: number; avgBedtime: number | null; avgWakeTime: number | null; avgScore: number };
  heart: { avgRestingHR: number };
  hrv: { avgRmssd: number };
  activity: { avgSteps: number; totalSteps: number };
  spo2: { avgValue: number };
  weight: { latest: number | null; change: number | null };
}

export interface HealthStats {
  dateRange: { start: string | null; end: string | null };
  sleep: {
    avgDuration: number;
    avgEfficiency: number;
    avgBedtime: number | null;
    avgWakeTime: number | null;
    avgScore: number;
    nightsTracked: number;
    byDay: { date: string; duration: number; efficiency: number; startTime?: string; endTime?: string; score: number }[];
    naps: { date: string; duration: number; startTime?: string; endTime?: string }[];
  };
  heart: {
    avgRestingHR: number;
    byDay: { date: string; restingHR: number }[];
    rollingBaseline: RollingBaselinePoint[];
  };
  hrv: {
    avgRmssd: number;
    byDay: { date: string; rmssd: number }[];
    rollingBaseline: RollingBaselinePoint[];
  };
  activity: {
    avgSteps: number;
    totalSteps: number;
    daysTracked: number;
    byDay: { date: string; steps: number }[];
  };
  spo2: {
    avgValue: number;
    byDay: { date: string; value: number }[];
    rollingBaseline: RollingBaselinePoint[];
  };
  weight: {
    latest: number | null;
    change: number | null;
    measurements: number;
    byDay: { date: string; weight: number }[];
  };
  previousPeriod?: PreviousPeriodStats;
}

export interface BiomarkerReferenceRange {
  name: string;
  level: string;
  lower_bound: number | null;
  upper_bound: number | null;
}

export interface BiomarkerData {
  id: string;
  name: string;
  category: string;
  results: {
    date: string;
    value: number;
    unit: string;
    level: string;
    referenceRanges: BiomarkerReferenceRange[];
  }[];
}

export async function fetchHealthStats(options: {
  view: "day" | "week" | "month" | "quarter" | "year";
  mode: "recent" | "calendar";
  anchor: string;
  signal: AbortSignal;
}): Promise<HealthStats> {
  const params = new URLSearchParams({
    view: options.view,
    mode: options.mode,
    anchor: options.anchor,
  });
  const res = await apiFetch(`${API_BASE}/api/health/stats?${params}`, { signal: options.signal });
  return parseApiJson(res, "Failed to fetch health stats");
}

export async function fetchBiomarkers(signal: AbortSignal): Promise<{ biomarkers: BiomarkerData[] }> {
  const res = await apiFetch(`${API_BASE}/api/health/biomarkers`, { signal });
  return parseApiJson(res, "Failed to fetch biomarkers");
}

// ============================================================================
// Day Health Stats
// ============================================================================

export type RangeStatus = "in_range" | "above" | "below";

export interface MetricWithRange {
  value: number;
  status: RangeStatus;
  personalRange: [number, number];  // [low, high] bounds
}

export interface DayHealthStats {
  date: string;
  hasData: boolean;
  activity?: {
    steps: number;
    caloriesOut: number;
    activeMinutes: number;  // fairly + very active
    floors?: number;
  };
  sleep?: {
    duration: number;       // ms
    efficiency: number;     // %
    deepMinutes?: number;
    lightMinutes?: number;
    remMinutes?: number;
    score?: {
      score: number;        // 0-100
      breakdown: {
        duration: number;
        deepSleep?: number;
        remSleep?: number;
        continuity: number;
        onsetLatency: number;
      };
      hasStageData: boolean;
    };
  };
  healthMetrics: {
    restingHR?: MetricWithRange;
    hrv?: MetricWithRange;
    spo2?: MetricWithRange;
    breathingRate?: MetricWithRange;
    skinTempVariation?: MetricWithRange;
  };
  outOfRangeCount: number;
  totalMetricCount: number;
}

export async function fetchDayHealth(date: string): Promise<DayHealthStats> {
  const res = await apiFetch(`${API_BASE}/api/day/${date}/health`);
  return parseApiJson(res, "Failed to fetch vitals");
}

// ============================================================================
// Spotify Track Images API
// ============================================================================

/**
 * Fetch cached album art URLs for a list of track URIs.
 * Returns a map of track URI → image URL for tracks that have cached images.
 */
export async function fetchTrackImages(uris: string[]): Promise<Record<string, string>> {
  if (uris.length === 0) return {};
  const res = await apiFetch(`${API_BASE}/api/spotify/track-images?uris=${encodeURIComponent(uris.join(","))}`);
  return parseApiJson(res, "Failed to fetch album art");
}

// ============================================================================
// Service Status & Sync API
// ============================================================================

export interface LastSyncRun {
  time: string;
  success: boolean;
  skipped: boolean;
  skipReason: string | null;
  interrupted: boolean;
  isRunning: boolean;
  eventsAdded: number;
  eventsUpdated: number;
  error: string | null;
  durationMs: number;
}

export interface SchedulerSourceStatus {
  source: string;
  description: string;
  enabled: boolean;
  isRunning: boolean;
  intervalMs: number;
  lastRun: LastSyncRun | null;
  nextRunAt: string | null;
  live: LiveStatus | null;
}

export interface InboxSourceStatus {
  source: string;
  filesProcessed: number;
  totalSize: number;
  totalEvents: number;
  lastProcessed: string | null;
  lastDetectedType: string | null;
}

export interface ServiceStatus {
  service: TimelineServiceStatus;
  scheduler: {
    enabled: boolean;
    sources: SchedulerSourceStatus[];
  };
  inbox: {
    enabled: boolean;
    watchedDirs: string[];
    sources: InboxSourceStatus[];
  };
  queue: Job[];
  freshness: SourceFreshness[];
}

export interface SyncHistoryEntry {
  id: number;
  job_id: number | null;
  source: string;
  started_at: string;
  finished_at: string | null;
  success: number;
  skipped: number;
  /** Scheduled skips this row stands for; started_at is the first, finished_at the latest. NULL counts as one run. */
  repeat_count: number | null;
  events_added: number;
  events_updated: number;
  error: string | null;
  duration_ms: number | null;
  metadata: string | null;
}

/** Mirrors `InboxParserInfo` in src/inbox/process.ts. */
export interface InboxParserInfo {
  name: string;
  label: string;
  account: "required" | "detected" | "unused";
  accountFormat: boolean;
  defaultPatterns: string[];
  tokenEligible: boolean;
}

/** An inbox source as GET /api/inbox/sources reports it (src/api/inbox-sources.ts). */
export interface InboxSourceInfo {
  name: string;
  type: "local" | "rclone";
  local: string;
  remote: string | null;
  parser: string;
  account: string | null;
  /** The `source_account` its events are stored under. */
  sourceAccount: string | null;
  /** Null when every file in the folder is read. */
  patterns: string[] | null;
  enabled: boolean;
  /** The folder `local` resolves to. */
  folder: string;
  /** Null while the sources are still read from config.toml. */
  updatedAt: string | null;
  /** The source has imported a file, so its account can't change. */
  accountLocked: boolean;
}

export interface InboxSourcesResponse {
  claudeDownloads?: boolean;
  /** Whether the sources live in app-state.db yet; until then they can't be edited. */
  imported: boolean;
  /** config.toml still has [inbox.sources.*] sections, which are ignored. */
  ignoredTomlSections: boolean;
  /** The worker's last failure to apply a change, if the latest one failed. */
  reloadError: string | null;
  basePath: string;
  archivePath: string | null;
  watchEnabled: boolean;
  parsers: InboxParserInfo[];
  sources: InboxSourceInfo[];
}

export interface InboxSourceFields {
  type: "local" | "rclone";
  local: string;
  remote?: string;
  parser: string;
  account?: string;
  patterns?: string[];
  enabled: boolean;
}

/** A refused save. `confirmFiles` carries how many files the save would import and archive. */
export class InboxSourceSaveError extends Error {
  constructor(
    message: string,
    readonly field: string | null,
    readonly confirmFiles: { count: number; archivePath: string; deletesFromRemote: boolean } | null,
  ) {
    super(message);
    this.name = "InboxSourceSaveError";
  }
}

interface SyncSourceConfigFieldBase {
  key: string;
  label: string;
  description?: string;
  required?: boolean;
  placeholder?: string;
}

/** Editable per-source setting descriptor. Mirrors `SyncSourceConfigField` in src/sync/types.ts. */
export type SyncSourceConfigField =
  | (SyncSourceConfigFieldBase & {
      type: "string";
      default?: string;
      format?: "path";
    })
  | (SyncSourceConfigFieldBase & { type: "boolean"; default?: boolean })
  | (SyncSourceConfigFieldBase & { type: "string-list"; default?: string[] })
  | (SyncSourceConfigFieldBase & {
      type: "number";
      default?: number;
      integer?: boolean;
      min?: number;
      max?: number;
    })
  | (SyncSourceConfigFieldBase & { type: "select"; options: string[]; default?: string });

export interface DiscordServerPreferences {
  sync: GuildSyncMode;
  timeline: GuildTimelineMode;
}

export type SyncSourceSettingsPatch = Record<
  string,
  // The object form is the Discord source's per-server `guilds` patch.
  string | number | boolean | string[] | null | Record<string, Partial<DiscordServerPreferences>>
>;

export interface SyncSourceConfigurationPatch {
  enabled?: boolean;
  interval?: string | null;
  settings?: SyncSourceSettingsPatch;
}

export class SyncSourceConfigurationError extends Error {
  readonly field: string | null;

  constructor(message: string, field: string | null) {
    super(message);
    this.name = "SyncSourceConfigurationError";
    this.field = field;
  }
}

/** A credential a source reads, as the API reports it: never its value. Mirrors `SourceSecretInfo` in src/api/secrets.ts. */
export interface SyncSourceSecretInfo {
  name: string;
  label: string;
  description?: string;
  /** The URL setting it is kept for. */
  boundTo?: string;
  source: "environment" | "store" | null;
  updatedAt: string | null;
  origin: string | null;
  canSet: boolean;
}

export interface SyncSourceInfo {
  name: string;
  description: string;
  configured: boolean;
  enabled: boolean;
  interval: string | null;
  effectiveInterval: string;
  effectiveIntervalMs: number;
  defaultInterval: string;
  settings: Record<string, unknown>;
  settingsSchema: SyncSourceConfigField[];
  secrets: SyncSourceSecretInfo[];
  authStatus?: "connected" | "needs-reauth" | "not-configured";
  connection?: import("@shared/oauth").GoogleHealthConnectionInfo;
}

export async function reviewGmailSearch(
  id: string, action: GmailReviewAction, signal: AbortSignal, selected?: string[],
): Promise<GmailReview | { tooLarge: true } | { waiting: true; expires: number } | { done: true; choices?: GmailOption[] }> {
  const draft = action === "review" && id.startsWith("t3?") ? new URLSearchParams(id.slice(3)) : undefined;
  const res = await apiFetch(API_BASE + GMAIL_REVIEW_API, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal, cache: "no-store",
    body: JSON.stringify(draft ? {
      action: "open", purpose: draft.get("purpose"), query: draft.get("query"),
      t3: { environment: draft.get("environment"), project: draft.get("project"), thread: draft.get("thread") },
    } : { id, action, selected }),
  });
  return parseApiJson(res, "Couldn’t load this request.");
}

export async function gmailSubscriptions(stop?: string): Promise<GmailSubscription[]> {
  const res = await apiFetch(API_BASE + GMAIL_SUBSCRIPTIONS, {
    cache: "no-store",
    ...(stop && { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ stop }) }),
  });
  return parseApiJson(res, "Couldn’t load followed conversations.");
}

export async function fetchGmailPreview(date: string | undefined, signal: AbortSignal): Promise<GmailPreview> {
  const url = API_BASE + "/api/gmail/preview" + (date ? "?date=" + encodeURIComponent(date) : "");
  return parseApiJson(await apiFetch(url, { signal, cache: "no-store" }), "Couldn’t load Gmail preview.");
}

export async function disconnectGmail(): Promise<void> {
  const res = await apiFetch(API_BASE + "/api/sync/sources/gmail/disconnect", { method: "POST" });
  if (!res.ok) throw new Error("Couldn’t disconnect Gmail.");
}

export async function connectGoogle(source: "gmail" | "google-health", file: File | undefined, signal: AbortSignal): Promise<string> {
  let client: { web: { client_id: string; client_secret: string } } | undefined;
  if (file) {
    try {
      if (file.size > MAX_OAUTH_CLIENT_BYTES) throw new Error();
      const { web } = JSON.parse(await file.text());
      if (!web?.client_id || !web.client_secret) throw new Error();
      client = { web: { client_id: web.client_id, client_secret: web.client_secret } };
    } catch {
      throw new Error("Select a Google Web application client JSON file.");
    }
  }
  const start = (sameAccount?: boolean) => apiFetch(`${API_BASE}${source === "gmail" ? GMAIL_CONNECT : GOOGLE_HEALTH_CONNECT}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client, sameAccount }),
    signal, redirect: "error",
  });
  let response = await start();
  if (source === "google-health" && response.status === 409 && !signal.aborted) {
    if (!window.confirm("Timeline couldn’t verify your previous Google account. Only continue if you’ll sign in with the same account. Using another account would mix its health data with your history.")) {
      throw new Error("Sign-in cancelled. Your connection is unchanged.");
    }
    response = await start(true);
  }
  if (response.status === 400) throw new Error("Check the redirect URI in Google Cloud setup and select the matching web client JSON.");
  if (response.status === 401 || response.status === 403) throw new Error("Sign in to Timeline over HTTPS and try again.");
  const failed = "Couldn’t start Google sign-in. Try again.";
  // Some of the server's reasons are codes, so every other failure gets the same sentence.
  const result = await parseApiJson<{ url?: unknown }>(response, failed).catch(() => null);
  if (typeof result?.url === "string" && URL.canParse(result.url) && new URL(result.url).origin === "https://accounts.google.com") return result.url;
  throw new Error(failed);
}

export interface SyncSourcesResponse {
  sources: SyncSourceInfo[];
}

export async function fetchServiceStatus(signal: AbortSignal): Promise<ServiceStatus> {
  const res = await apiFetch(`${API_BASE}/api/status`, { signal });
  return parseApiJson<ServiceStatus>(res, "Failed to load service status");
}

export async function fetchReleaseStatus(signal: AbortSignal): Promise<ReleaseStatus> {
  const res = await apiFetch(`${API_BASE}/api/releases/latest`, { signal });
  return parseApiJson<ReleaseStatus>(res, "Failed to check releases");
}

/** Mirrors `TranscriptionStatus` in src/api/transcription.ts. */
export interface TranscriptionStatus {
  key: Omit<SyncSourceSecretInfo, "canSet" | "boundTo">;
  /** Credits left this billing period; null with no key or when ElevenLabs could not say. */
  balance: { remaining: number; limit: number; resetsAt: string | null } | null;
  balanceError: string | null;
}

export async function fetchTranscriptionStatus(signal: AbortSignal): Promise<TranscriptionStatus> {
  const res = await apiFetch(`${API_BASE}/api/transcription/status`, { signal });
  return parseApiJson<TranscriptionStatus>(res, "Failed to load transcription status");
}

/** Mirrors `RecordingTranscript` in src/api/transcription.ts. */
export interface RecordingTranscript {
  timeZone: string;
  unavailable: string | null;
  /** Why the audio cannot be levelled first, or null when it can. */
  levellingUnavailable: string | null;
  /** The engines a run can be made with, the default first. */
  engines: string[];
  /** `quote` is sent back with the request, which is refused if it has changed. */
  estimate: { credits: number; keyterms: string[]; quote: string };
  correctedTerms?: string[];
  possiblyCharged: boolean;
  run: TranscriptRun | null;
  /** A version made beside the current transcript since the owner last chose one. */
  newVersion: TranscriptRun | null;
  /** The done version the current one replaced. */
  previous: TranscriptRun | null;
  saved?: TranscriptRun[];
  /** Whom a speaker can be named as, once there is a transcript to name. */
  /** `allOthers`: every other person Timeline knows on the call is offered, so suggestions can rely on `others`. */
  parties: { self: string | null; others: string[]; allOthers: boolean } | null;
}

/** Mirrors `TranscriptRunView` in src/api/transcription.ts. */
export interface TranscriptRun {
  id: number;
  status: "sending" | "done" | "failed" | "interrupted";
  engine: string;
  preparation: AudioPreparation;
  speakerLimit?: number | null;
  requestedAt: string;
  finishedAt: string | null;
  creditsEstimate: number;
  error: string | null;
  canRetry: boolean;
  words: number | null;
  /** What a new run would make differently: the default model, or the levelling settings, have changed since. */
  olderInputs: "model" | "levelling" | null;
  revision?: string;
  correctionCount?: number;
  /** Null for a version other than the current one. */
  turns: { originalSpeakerId?: string; speakerId: string | null; speaker: string; start: number; time: string; text: string }[] | null;
  speakers: TranscriptSpeaker[] | null;
}

/** How a run's audio is prepared before it is sent. */
export type AudioPreparation = "original" | "levelled";

/** Mirrors `TranscriptComparison` in src/api/transcription.ts. */
export interface TranscriptComparison {
  current: TranscriptRun & { speakerCount: number };
  other: TranscriptRun & { speakerCount: number };
  stretches: {
    start: number;
    end: number;
    from: string;
    to: string;
    changed: number;
    current: ComparedTurn[];
    other: ComparedTurn[];
  }[];
  /** Names the other version's speakers would take from the current one's, sent back with the choice to keep them. */
  carriedNames: { speakerId: string; label: string; name: string }[];
  /** The current version's names the suggestions came from. */
  currentNames: Record<string, string>;
}

export interface ComparedTurn {
  speaker: string;
  parts: { text: string; changed: boolean }[];
}

/** Mirrors `SpeakerView` in src/api/transcription.ts. */
export interface TranscriptSpeaker {
  id: string;
  /** "Speaker N", whatever the name. */
  label: string;
  name: string | null;
  turnCount: number;
  samples: string[];
}

export async function fetchLevellingSuggestion(eventId: number, signal: AbortSignal): Promise<boolean> {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/levelling`, { signal });
  return parseApiJson(res, "Failed to check the recording's levels");
}

/** Null when the recording has no waveform, or the seconds to wait while the host analyses another call. */
export async function fetchCallWaveform(eventId: number, signal: AbortSignal): Promise<CallWaveform | number | null> {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/waveform`, { signal });
  if ([404, 413, 415].includes(res.status)) return null;
  if (res.status !== 503) return parseApiJson<CallWaveform>(res, "Could not load waveform");
  if (!res.headers.has("Retry-After")) return null;
  const seconds = Number(res.headers.get("Retry-After"));
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) throw new Error("Invalid retry interval");
  return seconds;
}

export async function fetchRecordingTranscript(eventId: number, signal: AbortSignal): Promise<RecordingTranscript> {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/transcript`, { signal });
  return parseApiJson<RecordingTranscript>(res, "Failed to load the transcript");
}

export type TranscriptChange = { runId: number } & (
  | { correction: TranscriptCorrection; revision: string }
  | { names: Record<string, string>; previous: Record<string, string>; revision?: string }
  | { edit: { from: number; through: number; target: { id: string } | { name: string } | null }; previous: Record<string, string>; revision: string }
);

export async function editTranscript(eventId: number, change: TranscriptChange): Promise<RecordingTranscript> {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/transcript`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
  return parseApiJson<RecordingTranscript>(res, "Failed to edit the transcript");
}

/** Where the current transcript and the version `runId` differ. Sends nothing to ElevenLabs. */
export async function fetchTranscriptComparison(eventId: number, runId: number, signal: AbortSignal): Promise<TranscriptComparison> {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/transcript/compare?with=${runId}`, { signal });
  return parseApiJson<TranscriptComparison>(res, "Failed to compare the transcripts");
}

/** A new version as a view showed it. */
export type SeenVersion = Pick<TranscriptRun, "id" | "status">;

/**
 * Makes `runId` the recording's transcript, or with the current run's id
 * keeps it. `currentRunId` and `newVersion` are the current run and new
 * version the view showed, so a stale view is refused. `names`, by speaker
 * id, names a version not yet named, with `namesFrom` the current version's
 * names they were suggested from. Sends nothing to ElevenLabs.
 */
export async function chooseTranscript(
  eventId: number,
  runId: number,
  currentRunId: number,
  newVersion: SeenVersion | null,
  names?: { names: Record<string, string>; namesFrom: Record<string, string> },
): Promise<RecordingTranscript> {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/transcript/current`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId, currentRunId, newVersion, ...names }),
  });
  return parseApiJson<RecordingTranscript>(res, "Failed to choose the transcript");
}

export async function fetchRecordings(filters: Record<string, string>, cursor: string | undefined, signal: AbortSignal) {
  const params = new URLSearchParams(filters);
  if (cursor) params.set("cursor", cursor);
  const res = await apiFetch(`${API_BASE}/api/recordings?${params}`, { signal });
  return parseApiJson<RecordingsPage>(res, "Could not load recordings");
}

export async function scribeVocabulary(eventId: number | undefined, signal: AbortSignal, change?: VocabularyChange) {
  const res = await apiFetch(`${API_BASE}/api/transcription/vocabulary${eventId === undefined ? "" : `?recording=${eventId}`}`, {
    signal,
    ...(change && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) }),
  });
  return parseApiJson<Vocabulary>(res, "Could not load vocabulary lists");
}

export async function estimateTranscription(eventId: number, terms: string[], signal: AbortSignal) {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/transcribe/estimate`, {
    method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(terms),
  });
  return parseApiJson<RecordingTranscript["estimate"]>(res, "Could not estimate transcription");
}

/** Asks for a paid transcription on the quote the person confirmed. */
export async function requestTranscription(
  eventId: number,
  quote: string,
  keyterms: string[],
  acceptPossibleCharge: boolean,
  preparation: AudioPreparation,
  engine: string,
  speakerLimit: number | null,
): Promise<RecordingTranscript> {
  const res = await apiFetch(`${API_BASE}/api/call-recordings/${eventId}/transcribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ quote, keyterms, acceptPossibleCharge, preparation, engine, speakerLimit }),
  });
  return parseApiJson<RecordingTranscript>(res, "Failed to start transcribing");
}

export async function fetchT3Integration(signal: AbortSignal): Promise<T3Integration> {
  const response = await apiFetch(`${API_BASE}${T3_API}`, { signal, cache: "no-store" });
  return parseApiJson(response, "Couldn’t load T3 Code settings.");
}

export type T3Action =
  | { action: "connect"; url: string }
  | { action: "disconnect" | "restore" }
  | { action: "add"; ids: string[] }
  | { action: "automatic"; enabled: boolean };

export async function updateT3Integration({ action, ...body }: T3Action, signal: AbortSignal) {
  const res = await apiFetch(`${API_BASE}${T3_API}/${action}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal, redirect: "error",
  });
  return parseApiJson<{ url?: string; revoked?: boolean }>(res, "Couldn’t update T3 Code settings.");
}

export async function fetchBackupStatus(signal: AbortSignal): Promise<BackupStatus> {
  const res = await apiFetch(`${API_BASE}/api/status/backups?history=1`, { signal, cache: "no-store" });
  return parseApiJson<BackupStatus>(res, "Couldn’t load backup status.");
}

export async function fetchIndexingStatus(signal: AbortSignal): Promise<IndexingStatus> {
  const res = await apiFetch(`${API_BASE}/api/status/indexing`, { signal, cache: "no-store" });
  return parseApiJson<IndexingStatus>(res, "Couldn’t load indexing status.");
}

export async function fetchNetworkSettings(signal: AbortSignal): Promise<NetworkSettings> {
  const res = await apiFetch(`${API_BASE}/api/settings/network`, { signal });
  return parseApiJson<NetworkSettings>(res, "Failed to load network settings");
}

export async function updateNetworkSettings(settings: NetworkSettings): Promise<NetworkSettings> {
  const res = await apiFetch(`${API_BASE}/api/settings/network`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
  return parseApiJson<NetworkSettings>(res, "Failed to save network settings");
}

export async function fetchSyncSources(signal: AbortSignal): Promise<SyncSourcesResponse> {
  const res = await apiFetch(`${API_BASE}/api/sync/sources`, { signal });
  return parseApiJson(res, "Failed to load sync sources");
}

export interface RemoteAgentsSshState {
  publicKey: string | null;
  authorizedKeysLine: string | null;
  host: { label: string; trusted: boolean } | null;
}

export type RemoteAgentsConnectionTest =
  | { status: "untrusted"; host: string; fingerprint: string; changed: boolean }
  | { status: "ok"; host: string; targets: Record<string, { available: boolean; detail?: string }> }
  | { status: "error"; host: string; error: string };

const REMOTE_AGENTS_SSH = `${API_BASE}/api/sync/sources/remote-agents/ssh`;

export async function fetchRemoteAgentsSsh(signal: AbortSignal): Promise<RemoteAgentsSshState> {
  const res = await apiFetch(REMOTE_AGENTS_SSH, { signal });
  return parseApiJson<RemoteAgentsSshState>(res, "Failed to load SSH key state");
}

export async function generateRemoteAgentsKey(replace: boolean): Promise<void> {
  const res = await apiFetch(`${REMOTE_AGENTS_SSH}/key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ replace }),
  });
  await parseApiJson<unknown>(res, "Failed to generate SSH key");
}

export async function testRemoteAgentsConnection(): Promise<RemoteAgentsConnectionTest> {
  const res = await apiFetch(`${REMOTE_AGENTS_SSH}/test`, { method: "POST" });
  return parseApiJson<RemoteAgentsConnectionTest>(res, "Failed to test connection");
}

export async function trustRemoteAgentsHost(fingerprint: string): Promise<RemoteAgentsConnectionTest> {
  const res = await apiFetch(`${REMOTE_AGENTS_SSH}/trust`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fingerprint }),
  });
  return parseApiJson<RemoteAgentsConnectionTest>(res, "Failed to trust host");
}

/**
 * Saves a secret for the server at `origin`, or removes it when value is null.
 * The reply never carries a value.
 */
export async function saveSecret(name: string, value: string | null, origin: string | null): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/secrets/${encodeURIComponent(name)}`, value === null
    ? { method: "DELETE" }
    : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value, origin }) });
  await parseApiJson<unknown>(res, value === null ? "Failed to remove" : "Failed to save");
}

const syncSourceConfigurationQueue = new Map<string, Promise<void>>();

async function sendSyncSourceConfiguration(
  source: string,
  patch: SyncSourceConfigurationPatch
): Promise<SyncSourceInfo> {
  const res = await apiFetch(`${API_BASE}/api/sync/sources/${encodeURIComponent(source)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  try {
    return await parseApiJson<SyncSourceInfo>(res, "Failed to update sync source configuration");
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const { field } = error.body;
    throw new SyncSourceConfigurationError(error.message, typeof field === "string" ? field : null);
  }
}

export async function updateSyncSourceConfiguration(
  source: string,
  patch: SyncSourceConfigurationPatch
): Promise<SyncSourceInfo> {
  const previous = syncSourceConfigurationQueue.get(source);
  const request = previous === undefined
    ? sendSyncSourceConfiguration(source, patch)
    : previous.then(() => sendSyncSourceConfiguration(source, patch));
  const settled = request.then(
    () => {},
    () => {}
  );
  syncSourceConfigurationQueue.set(source, settled);

  try {
    return await request;
  } finally {
    if (syncSourceConfigurationQueue.get(source) === settled) {
      syncSourceConfigurationQueue.delete(source);
    }
  }
}

export async function fetchSyncHistory(options: {
  source?: string;
  limit?: number;
  signal: AbortSignal;
}): Promise<{ entries: SyncHistoryEntry[]; count: number }> {
  const params = new URLSearchParams();
  if (options?.source) params.set("source", options.source);
  if (options?.limit) params.set("limit", String(options.limit));
  const res = await apiFetch(`${API_BASE}/api/status/sync-history?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to load sync history");
}

export async function fetchInboxSources(signal: AbortSignal): Promise<InboxSourcesResponse> {
  const res = await apiFetch(`${API_BASE}/api/inbox/sources`, { signal });
  return parseApiJson(res, "Failed to load inbox sources");
}

export async function fetchInboxAccounts(parser: string, signal: AbortSignal): Promise<string[]> {
  const res = await apiFetch(`${API_BASE}/api/inbox/accounts?${new URLSearchParams({ parser })}`, { signal });
  return (await parseApiJson<{ accounts: string[] }>(res, "Failed to load accounts")).accounts;
}

/** Adds a source, or with `expectedUpdatedAt` replaces an existing source's fields. */
export async function saveInboxSource(
  request: { name: string; fields: InboxSourceFields; expectedUpdatedAt?: string; confirmFiles?: number },
): Promise<InboxSourceInfo> {
  const { name, fields, expectedUpdatedAt, confirmFiles } = request;
  const editing = expectedUpdatedAt !== undefined;
  const res = await apiFetch(
    editing ? `${API_BASE}/api/inbox/sources/${encodeURIComponent(name)}` : `${API_BASE}/api/inbox/sources`,
    {
      method: editing ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(editing ? { expectedUpdatedAt } : { name }), ...fields, confirmFiles }),
    },
  );
  try {
    return await parseApiJson<InboxSourceInfo>(res, "Failed to save the inbox source");
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const { field, count, archivePath, deletesFromRemote } = error.body;
    const confirm = field === "confirmFiles" && typeof count === "number"
      ? { count, archivePath: String(archivePath ?? ""), deletesFromRemote: deletesFromRemote === true }
      : null;
    throw new InboxSourceSaveError(error.message, typeof field === "string" ? field : null, confirm);
  }
}

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type JobKind = "sync" | "inbox-process" | "transcribe";

export interface Job {
  id: number;
  kind: JobKind;
  source: string | null;
  payload: Record<string, unknown>;
  dedupeKey: string | null;
  status: JobStatus;
  priority: number;
  attempt: number;
  maxAttempts: number;
  enqueuedAt: string;
  notBefore: string;
  startedAt: string | null;
  finishedAt: string | null;
  workerId: string | null;
  workerLeaseUntil: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
  trigger: string;
}

export const TERMINAL_JOB_STATUSES: JobStatus[] = ["succeeded", "failed", "cancelled"];

export function isJobTerminal(job: Pick<Job, "status">): boolean {
  return TERMINAL_JOB_STATUSES.includes(job.status);
}

export interface TriggerSyncResponse {
  success: boolean;
  jobId?: number;
  deduped?: boolean;
  message: string;
}

export async function triggerSyncSource(source: string): Promise<TriggerSyncResponse> {
  const res = await apiFetch(`${API_BASE}/api/status/trigger-sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source }),
  });
  return parseApiJson(res, "Failed to trigger sync");
}

export interface UploadInboxResponse {
  success: boolean;
  filename?: string;
  jobId?: number;
  deduped?: boolean;
  message: string;
}

export async function checkClaudeDownload(signal: AbortSignal): Promise<string> {
  const response = await apiFetch(`${API_BASE}/api/inbox/claude/download-check`, {
    method: "POST",
    headers: { "X-Timeline-Download-Check": "1" },
    signal,
  });
  const result = await parseApiJson<{ message?: unknown }>(response, "Could not run the download check.");
  if (typeof result.message !== "string") throw new Error("Missing download check result");
  return result.message;
}

export async function collectClaudeExport(
  request: { source: string; account: string; parts: ClaudePart[]; expires: number },
  signal: AbortSignal,
  progress: (index: number) => void,
): Promise<UploadInboxResponse> {
  const response = await apiFetch(`${API_BASE}/api/inbox/claude/collect`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Timeline-Collect": "1" },
    body: JSON.stringify(request), signal, referrerPolicy: "no-referrer", redirect: "error", cache: "no-store",
  });
  if (!response.ok) await parseApiJson(response, "Could not start automatic downloads. Select ZIPs manually.");
  if (!response.body) throw new Error("Missing import result");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Missing import result");
      const lines = (pending + value).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (Number.isInteger(event.index)) progress(event.index);
        else if (typeof event.success === "boolean" && typeof event.message === "string") return event;
        else throw new Error("Unexpected download progress");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export type InboxUpload = File | { files: File[]; expected: string[] };

export function uploadSizeError(parser: string, size: number): string | undefined {
  if (parser === "google-timeline") {
    if (size > TIMELINE_UPLOAD_LIMIT) return `Choose a Google Timeline file of at most ${TIMELINE_UPLOAD_LIMIT / 1024 ** 2} MiB.`;
  } else if (size >= BROWSER_UPLOAD_LIMIT) {
    return "For files of 128 MiB or more, set up a watched folder in Sync.";
  }
}

export async function uploadInboxFile({ file, source, parser, expectedUpdatedAt }: {
  file: InboxUpload;
  source: string;
  parser: string;
  expectedUpdatedAt?: string;
}): Promise<UploadInboxResponse> {
  if (parser === "google-timeline" && file instanceof File) {
    const res = await apiFetch(`${API_BASE}/api/inbox/upload`, {
      method: "PUT",
      headers: {
        "X-Timeline-Source": source,
        "X-Timeline-Filename": encodeURIComponent(file.name),
        ...(expectedUpdatedAt && { "X-Timeline-Updated-At": expectedUpdatedAt }),
      },
      body: file,
    });
    return parseApiJson(res, `Upload failed (HTTP ${res.status}).`);
  }
  const formData = new FormData();
  if (file instanceof File) {
    formData.append("file", file);
  } else {
    formData.append("expected", [...file.expected].sort().join(","));
    for (const part of file.files) {
      const name = canonicalPart(part.name);
      if (!name) throw new Error("Invalid Claude ZIP name");
      formData.append("claudeParts[]", part, name);
    }
  }
  formData.append("source", source);
  if (expectedUpdatedAt) formData.append("expectedUpdatedAt", expectedUpdatedAt);
  const res = await apiFetch(`${API_BASE}/api/inbox/upload`, {
    method: "POST",
    body: formData,
  });
  if (res.status === 413) {
    const guidance = file instanceof File ? "" : " Use the Claude folder import for larger batches.";
    throw new ApiError(`The upload exceeds 128 MiB.${guidance}`, res.status);
  }
  return parseApiJson(res, `Upload failed (HTTP ${res.status}).`);
}

export interface BankStatementRequest {
  files: readonly File[];
  /** The account's inbox source, once it has one. */
  source: string | null;
  /** The columns as the owner has corrected them. */
  layout: StatementLayout | null;
  /** The key of the table to read from PDFs that have several, or null for the account's usual one. */
  table: string | null;
}

function bankStatementForm(request: BankStatementRequest): FormData {
  const form = new FormData();
  for (const file of request.files) form.append("files", file);
  if (request.source !== null) form.append("source", request.source);
  if (request.layout) form.append("layout", JSON.stringify(request.layout));
  if (request.table !== null) form.append("table", request.table);
  return form;
}

export async function previewBankStatement(request: BankStatementRequest, signal: AbortSignal): Promise<StatementPreview> {
  const res = await apiFetch(`${API_BASE}/api/inbox/bank/preview`, { method: "POST", body: bankStatementForm(request), signal });
  return parseApiJson(res, "Couldn’t read these files.");
}

/**
 * Saves the account's columns and queues the files as one import. Refused when it would no longer do what `preview` says,
 * or has a doubt that `preview` didn't, or the account is no longer called `account`.
 */
export async function importBankStatement(request: BankStatementRequest & { account: string }, preview: StatementPreview): Promise<UploadInboxResponse> {
  const form = bankStatementForm(request);
  form.append("account", request.account);
  form.append("added", String(preview.added));
  form.append("corrected", String(preview.corrected));
  for (const doubt of doubts(preview)) form.append("doubts", doubt);
  const res = await apiFetch(`${API_BASE}/api/inbox/bank/import`, { method: "POST", body: form });
  return parseApiJson(res, "Import failed.");
}

/** Null when there is no such job. */
export async function fetchJob(id: number): Promise<Job | null> {
  const res = await apiFetch(`${API_BASE}/api/jobs/${id}`);
  if (res.status === 404) return null;
  return (await parseApiJson<{ job: Job }>(res, "Failed to fetch job")).job;
}

export async function listJobs(options?: {
  status?: JobStatus | JobStatus[];
  source?: string;
  kind?: JobKind;
  limit?: number;
  offset?: number;
}): Promise<{ jobs: Job[]; count: number }> {
  const params = new URLSearchParams();
  if (options?.status) {
    const statuses = Array.isArray(options.status) ? options.status : [options.status];
    params.set("status", statuses.join(","));
  }
  if (options?.source) params.set("source", options.source);
  if (options?.kind) params.set("kind", options.kind);
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.offset) params.set("offset", String(options.offset));
  const res = await apiFetch(`${API_BASE}/api/jobs?${params}`);
  return parseApiJson(res, "Failed to fetch jobs");
}

// ============================================================================
// MCP Recording API
// ============================================================================

export type McpTransport = "http" | "stdio";

export interface McpSessionSummary {
  id: string;
  transport: McpTransport;
  client_name: string | null;
  client_version: string | null;
  token_hash: string | null;
  /** Label of the managed token the session used; null for MCP_TOKENS and stdio. */
  token_label: string | null;
  created_at: string;
  last_activity_at: string;
  call_count: number;
  error_count: number;
  last_call_at: string | null;
}

export interface McpSession {
  id: string;
  transport: McpTransport;
  client_name: string | null;
  client_version: string | null;
  token_hash: string | null;
  token_label: string | null;
  created_at: string;
  last_activity_at: string;
}

export interface McpToolCall {
  id: number;
  session_id: string;
  tool_name: string;
  args_json: string | null;
  args_chars: number;
  result_text: string | null;
  result_chars: number;
  is_error: number;
  truncated: number;
  duration_ms: number;
  created_at: string;
}

export interface McpSessionStats {
  call_count: number;
  error_count: number;
  avg_duration_ms: number | null;
}

export interface McpSessionDetail {
  session: McpSession;
  calls: McpToolCall[];
  count: number;
  stats: McpSessionStats;
}

export interface McpToken {
  id: number;
  label: string;
  read_only: boolean;
  tailnet_only: boolean;
  created_at: string;
  last_used_at: string | null;
  last_client: string | null;
  revoked_at: string | null;
}

export async function fetchMcpTokens(signal: AbortSignal): Promise<{ tokens: McpToken[]; env_token_count: number }> {
  const res = await apiFetch(`${API_BASE}/api/mcp/tokens`, { signal });
  return parseApiJson(res, "Failed to load MCP tokens");
}

export interface McpConnectInfo {
  /** `[server].public_url` from the service's config, when set. */
  public_url: string | null;
  /** What the menu bar app records: unavailable when Remote Access is not set up on the service's host. */
  public_access: { state: "unavailable" } | { state: "off" } | { state: "on"; until: string };
}

export async function fetchMcpConnectInfo(signal: AbortSignal): Promise<McpConnectInfo> {
  const res = await apiFetch(`${API_BASE}/api/mcp/connect`, { signal });
  return parseApiJson(res, "Failed to load MCP connection details");
}

/** Create a token; the response is the only time its value is available. */
export async function createMcpToken(input: { label: string; read_only: boolean; tailnet_only: boolean }): Promise<{ id: number; token: string }> {
  const res = await apiFetch(`${API_BASE}/api/mcp/tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseApiJson(res, "Failed to create MCP token");
}

export async function revokeMcpToken(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/mcp/tokens/${id}`, { method: "DELETE" });
  await parseApiJson<{ ok: true }>(res, "Failed to revoke MCP token");
}

export interface McpCheckpoint {
  name: string;
  position: number;
  /** When the event at position was added to Timeline. */
  added_at: string | null;
  used_at: string;
  expires_at: string;
}

export async function fetchMcpCheckpoints(signal: AbortSignal): Promise<{ checkpoints: McpCheckpoint[]; new_checkpoint_days: number }> {
  const res = await apiFetch(`${API_BASE}/api/mcp/checkpoints`, { signal });
  return parseApiJson(res, "Failed to load checkpoints");
}

export async function deleteMcpCheckpoint(name: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/mcp/checkpoints/${encodeURIComponent(name)}`, { method: "DELETE" });
  await parseApiJson<{ ok: true }>(res, "Failed to delete checkpoint");
}

export async function fetchMcpSessions(options: {
  limit?: number;
  offset?: number;
  signal: AbortSignal;
}): Promise<{ sessions: McpSessionSummary[]; count: number }> {
  const params = new URLSearchParams();
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.offset) params.set("offset", String(options.offset));
  const res = await apiFetch(`${API_BASE}/api/mcp/sessions?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch MCP sessions");
}

export async function fetchMcpSession(
  id: string,
  options: { limit?: number; offset?: number; signal: AbortSignal },
): Promise<McpSessionDetail> {
  const params = new URLSearchParams();
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.offset) params.set("offset", String(options.offset));
  const res = await apiFetch(`${API_BASE}/api/mcp/sessions/${encodeURIComponent(id)}?${params}`, { signal: options?.signal });
  return parseApiJson(res, "Failed to fetch MCP session");
}

/** How many polls in a row may fail before a job counts as lost. */
const MAX_FAILED_POLLS = 5;

/**
 * Poll a job until it reaches a terminal state or the abort signal fires.
 * Resolves with the terminal job; rejects if the job is missing or aborted,
 * or once the service has not answered several polls in a row.
 */
export async function waitForJob(
  id: number,
  options?: { intervalMs?: number; signal?: AbortSignal; onUpdate?: (job: Job) => void }
): Promise<Job> {
  const intervalMs = options?.intervalMs ?? 1000;
  const signal = options?.signal;
  let failedPolls = 0;

  while (true) {
    if (signal?.aborted) {
      throw new DOMException("waitForJob aborted", "AbortError");
    }
    let job: Job | null | undefined;
    try {
      job = (await fetchJob(id)) ?? null;
      failedPolls = 0;
    } catch (error) {
      // The job runs on in the service, which may only be restarting.
      const refused = error instanceof ApiError && error.status < 500;
      if (refused || ++failedPolls >= MAX_FAILED_POLLS) throw error;
    }
    if (job === null) {
      throw new Error(`Job ${id} not found`);
    }
    if (job) {
      options?.onUpdate?.(job);
      if (isJobTerminal(job)) {
        return job;
      }
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, intervalMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("waitForJob aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// ============================================================================
// Music / Playlists
// ============================================================================

export type { MusicPeriod, MusicRankingsOverview, MusicRecentResponse } from "@platforms/spotify/shared/music";

export interface PlaylistPoint {
  date: string; // YYYY-MM-DD
  count: number;
}

export interface TrackedPlaylist {
  playlistId: string;
  name: string | null;
  imageUrl: string | null;
  latestCount: number;
  latestDate: string;
  firstDate: string;
  /** Best-effort playlist creation date (YYYY-MM-DD), or null if not yet known. */
  createdDate: string | null;
  observations: number;
  series: PlaylistPoint[];
}

export interface PlaylistObservationPoint extends PlaylistPoint {
  origin: string; // 'api' | 'seed'
}

export interface PlaylistDetail {
  playlistId: string;
  name: string | null;
  imageUrl: string | null;
  /** Best-effort playlist creation date (YYYY-MM-DD), or null if not yet known. */
  createdDate: string | null;
  observations: PlaylistObservationPoint[];
}

export interface SpotifyFriendLatestListen {
  eventId: number;
  person: string;
  spotifyId: string;
  contactId: number | null;
  name: string;
  avatarUrl: string | null;
  timestamp: string;
  trackName: string;
  artistName: string | null;
  albumName: string | null;
  imageUrl: string | null;
}

export async function fetchTrackedPlaylists(signal: AbortSignal): Promise<{ playlists: TrackedPlaylist[] }> {
  const res = await apiFetch(`${API_BASE}/api/playlists`, { signal });
  return parseApiJson(res, "Failed to fetch playlists");
}

export async function fetchMusicAlbums(period: MusicPeriod, signal: AbortSignal): Promise<MusicAlbumRankings> {
  const res = await apiFetch(`${API_BASE}/api/music/albums?period=${encodeURIComponent(period)}`, { signal });
  return parseApiJson(res, "Failed to fetch album rankings");
}

export async function fetchMusicRankings(
  period: MusicPeriod,
  signal: AbortSignal,
): Promise<MusicRankingsOverview> {
  const res = await apiFetch(`${API_BASE}/api/music/rankings?period=${encodeURIComponent(period)}`, { signal });
  return parseApiJson(res, "Failed to fetch music rankings");
}

export async function fetchMusicExclusions(signal: AbortSignal): Promise<MusicExclusionsResponse> {
  const res = await apiFetch(`${API_BASE}/api/music/exclusions`, { signal });
  return parseApiJson(res, "Failed to fetch music exclusions");
}

export async function excludeFromTopLists(request: MusicExclusionRequest): Promise<MusicExclusion> {
  const res = await apiFetch(`${API_BASE}/api/music/exclusions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  return (await parseApiJson<{ exclusion: MusicExclusion }>(res, "Failed to exclude from top lists")).exclusion;
}

export async function includeInTopLists(id: number): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/music/exclusions/${id}`, { method: "DELETE" });
  await parseApiJson(res, "Failed to include in top lists");
}

export async function setExcludePrivateSessions(excluded: boolean): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/music/exclusions/private-sessions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ excluded }),
  });
  await parseApiJson(res, "Failed to save the private-session setting");
}

export async function fetchRecentMusicPlays(signal: AbortSignal): Promise<MusicRecentResponse> {
  const res = await apiFetch(`${API_BASE}/api/music/recent`, { signal });
  return parseApiJson(res, "Failed to fetch recent music plays");
}

export async function fetchLatestFriendListens(signal: AbortSignal): Promise<{ friends: SpotifyFriendLatestListen[] }> {
  const res = await apiFetch(`${API_BASE}/api/music/friends/latest`, { signal });
  return parseApiJson(res, "Failed to fetch latest friend listens");
}

export async function fetchPlaylistDetail(id: string, signal: AbortSignal): Promise<PlaylistDetail> {
  const res = await apiFetch(`${API_BASE}/api/playlists/${encodeURIComponent(id)}`, { signal });
  return parseApiJson(res, "Failed to fetch playlist");
}

// ============================================================================
// Shared agent memory
// ============================================================================

function memoryNotePath(project: string, name: string, suffix = ""): string {
  const query = project ? `?project=${encodeURIComponent(project)}` : "";
  return `${API_BASE}/api/memory/notes/${encodeURIComponent(name)}${suffix}${query}`;
}

/** The fields a save changes. `contactId` null unlinks the contact. */
export type MemoryNoteEdit =
  | Partial<Pick<MemoryNote, "kind" | "title" | "summary" | "details">>
  | { contactId: number | null };

export async function fetchMemoryIndex(signal: AbortSignal): Promise<MemoryIndexWithContacts> {
  const res = await apiFetch(`${API_BASE}/api/memory`, { signal });
  return parseApiJson<MemoryIndexWithContacts>(res, "Failed to load memory");
}

export async function fetchMemoryNote(project: string, name: string, signal: AbortSignal): Promise<MemoryNote | null> {
  const res = await apiFetch(memoryNotePath(project, name), { signal });
  if (res.status === 404) return null;
  return (await parseApiJson<{ note: MemoryNote }>(res, "Failed to load note")).note;
}

export async function fetchMemoryVersions(project: string, name: string, signal: AbortSignal): Promise<MemoryVersion[]> {
  const res = await apiFetch(memoryNotePath(project, name, "/versions"), { signal });
  return (await parseApiJson<{ versions: MemoryVersion[] }>(res, "Failed to load previous versions")).versions;
}

export async function updateMemoryNote(project: string, name: string, edit: MemoryNoteEdit): Promise<MemoryNote> {
  const res = await apiFetch(memoryNotePath(project, name), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(edit),
  });
  return (await parseApiJson<{ note: MemoryNote }>(res, "Failed to save note")).note;
}

export async function deleteMemoryNote(project: string, name: string): Promise<void> {
  const res = await apiFetch(memoryNotePath(project, name), { method: "DELETE" });
  await parseApiJson<{ ok: true }>(res, "Failed to delete note");
}

export async function restoreMemoryVersion(id: number): Promise<MemoryNote> {
  const res = await apiFetch(`${API_BASE}/api/memory/versions/${id}/restore`, { method: "POST" });
  return (await parseApiJson<{ note: MemoryNote }>(res, "Failed to restore note")).note;
}

/** Preview an import of claude.ai's claude-memory-<date>.zip or memories-000.zip (or its JSON), or with a preview's planId, run it. */
/** A preview of importing `file`, or with the preview's plan and the contact chosen for each person it listed, the import. */
export async function importClaudeMemory(file: File, plan?: { planId: string; links: MemoryImportLinks }): Promise<MemoryImportResult> {
  const query = plan ? `?plan=${encodeURIComponent(plan.planId)}&links=${encodeURIComponent(JSON.stringify(plan.links))}` : "";
  const res = await apiFetch(`${API_BASE}/api/memory/import${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });
  return parseApiJson<MemoryImportResult>(res, "Failed to read the export");
}

export async function setProjectUsesAccountMemory(project: string, useAccountMemory: boolean): Promise<void> {
  const res = await apiFetch(`${API_BASE}/api/memory/projects/${encodeURIComponent(project)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ useAccountMemory }),
  });
  await parseApiJson<{ ok: true }>(res, "Failed to change the project's memory setting");
}

export async function discordFollowRequest(conversationId: string, follow: string) {
  const params = new URLSearchParams({ conversationId, follow });
  const response = await apiFetch(`${API_BASE}${subscriptionPath("discord")}?${params}`);
  return parseApiJson<{ chat: string; task: string }>(response, "Couldn’t check the follow request.");
}

export async function followDestinations(source: FollowSource, conversationId: string, projectId: string | undefined, signal: AbortSignal) {
  const params = new URLSearchParams({ conversationId, destinations: "1" });
  if (projectId) params.set("projectId", projectId);
  const response = await apiFetch(`${API_BASE}${subscriptionPath(source)}?${params}`, { signal, cache: "no-store" });
  return parseApiJson<T3Choice[]>(response, "Couldn’t load T3 destinations.");
}

export async function followIcon(source: FollowSource, conversationId: string, iconFor: string, signal: AbortSignal) {
  const params = new URLSearchParams({ conversationId, iconFor });
  const response = await apiFetch(`${API_BASE}${subscriptionPath(source)}?${params}`, { signal, cache: "no-store" });
  return parseApiJson<{ icon: T3ProjectIcon | null }>(response, "Couldn’t load the T3 project icon.");
}

export async function conversationSubscription(
  source: FollowSource, conversationId: string, change?: { target: T3Target } | { webhook: string } | { stop: string } | { approve: string } | { decline: string },
) {
  const url = `${API_BASE}${subscriptionPath(source)}?${new URLSearchParams({ conversationId })}`;
  const response = await apiFetch(url, change && {
    method: "stop" in change || "decline" in change ? "DELETE" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
  return parseApiJson<ConversationSubscription>(response, "Couldn’t load the subscription.");
}
