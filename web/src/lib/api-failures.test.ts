import { afterEach, describe, expect, it, vi } from "vitest";
import { UNEXPECTED_ERROR } from "@shared/api-error";
import * as api from "./api";

const signal = new AbortController().signal;
const range = { startEventId: 1, endEventId: 2, format: {} };
const transport = { mode: "train", origin: {}, destination: {}, departure: "2026-01-01T00:00:00Z" };

/** Arguments that make each client function send its request, by whether it only reads. */
const reads: Record<string, unknown[]> = {
  fetchAuthStatus: [],
  fetchStats: [],
  fetchClaudeProjects: [signal],
  fetchWorkoutRoute: [1, signal],
  fetchDriveRoute: [1, signal],
  fetchDayEvents: [{ date: "2026-01-01", signal }],
  fetchConversations: [{ scope: "messages", signal }],
  fetchConversationSources: ["messages", signal],
  fetchCodingAgentConversations: [{ signal }],
  fetchCodingAgentConversationFilters: [signal],
  fetchConversation: [{ source: "discord", conversationId: "1", signal }],
  fetchPersonConversation: [{ key: "contact:1", limit: 50, order: "newest", signal }],
  fetchConversationAround: [{ source: "discord", conversationId: "1", eventId: 1, signal }],
  fetchConversationStats: [{ source: "discord", conversationId: "1", signal }],
  fetchConversationRefresh: [{ source: "discord", conversationId: "1" }, signal],
  fetchDiscordServers: [signal],
  fetchDiscordServer: ["1"],
  fetchDiscordServerLeaderboard: ["1", "all", signal],
  fetchContacts: [{ signal }],
  fetchContact: [1, signal],
  fetchContactPhotos: [1, signal],
  fetchUnlinkedIdentities: [{ signal }],
  fetchUnlinkedCount: [],
  fetchContactsCount: [],
  resolveContact: ["discord:alice"],
  fetchIdentityEvents: ["discord:alice", "discord", { signal }],
  fetchContactEvents: [1, { signal }],
  fetchContactSpotifySummary: [1, signal],
  fetchContactConversations: [1, signal],
  fetchContactSuggestions: [1, signal],
  fetchSuggestedContactsForIdentity: ["discord:alice", signal],
  fetchLinkSuggestions: [25, signal],
  fetchEvent: [1],
  fetchJournalState: ["2026-01-01", "model", signal],
  fetchSkippedIdentities: [signal],
  fetchSkippedCount: [],
  fetchEventAttachments: [1],
  fetchConversationMedia: [{ source: "discord", conversationId: "1", signal }],
  fetchAttachments: [{ signal }],
  fetchAttachmentsStats: [signal],
  fetchAttachmentDescriptionHistory: [{ signal }],
  fetchAttachmentDetail: [1, signal],
  fetchWakaTimeStats: [{ signal }],
  fetchWakaTimeProject: ["project", { signal }],
  fetchWakaTimeProjectSessions: ["project", { signal }],
  fetchCodingProjects: [{ signal }],
  fetchCodingProjectIcons: [signal],
  fetchCodingProjectConversations: ["project", { signal }],
  fetchMapEventsForDay: ["2026-01-01", signal],
  fetchSearch: [{ text: "hello" }, undefined, { signal }],
  fetchEvalCases: [signal],
  fetchEvalCase: [1, signal],
  fetchJudgementSummary: [signal],
  fetchDiscordSearchContext: [1, "UTC", signal],
  fetchSemanticSearch: [{ q: "hello", signal }],
  fetchHealthStats: [{ view: "week", mode: "recent", anchor: "2026-01-01", signal }],
  fetchBiomarkers: [signal],
  fetchDayHealth: ["2026-01-01"],
  fetchTrackImages: [["spotify:track:1"]],
  gmailSubscriptions: [],
  fetchGmailPreview: [undefined, signal],
  fetchServiceStatus: [signal],
  fetchReleaseStatus: [signal],
  fetchTranscriptionStatus: [signal],
  fetchLevellingSuggestion: [1, signal],
  fetchCallWaveform: [1, signal],
  fetchRecordingTranscript: [1, signal],
  fetchTranscriptComparison: [1, 2, signal],
  fetchRecordings: [{}, undefined, signal],
  scribeVocabulary: [undefined, signal],
  fetchT3Integration: [signal],
  fetchBackupStatus: [signal],
  fetchIndexingStatus: [signal],
  fetchNetworkSettings: [signal],
  fetchSyncSources: [signal],
  fetchRemoteAgentsSsh: [signal],
  fetchSyncHistory: [{ signal }],
  fetchInboxSources: [signal],
  fetchInboxAccounts: ["whatsapp", signal],
  fetchJob: [1],
  listJobs: [],
  fetchMcpTokens: [signal],
  fetchMcpConnectInfo: [signal],
  fetchMcpCheckpoints: [signal],
  fetchMcpSessions: [{ signal }],
  fetchMcpSession: ["1", { signal }],
  fetchTrackedPlaylists: [signal],
  fetchMusicAlbums: ["all", signal],
  fetchMusicRankings: ["all", signal],
  fetchMusicExclusions: [signal],
  fetchRecentMusicPlays: [signal],
  fetchPlaylistDetail: ["1", signal],
  fetchMemoryIndex: [signal],
  fetchMemoryNote: ["", "note", signal],
  fetchMemoryVersions: ["", "note", signal],
  followDestinations: ["discord", "1", undefined, signal],
  followIcon: ["discord", "1", "2", signal],
  filterFollow: ["1", "GET", signal],
  conversationSubscription: ["discord", "1"],
  login: ["password"],
};

const changes: Record<string, unknown[]> = {
  logout: [],
  refreshConversation: [{ source: "discord", conversationId: "1" }],
  exportConversationRange: [range, signal],
  discordBackfill: [{ action: "status" }, signal],
  editRecordingContacts: [1, { previous: [], contacts: [] }],
  createContact: ["Alice"],
  updateContact: [1, {}],
  deleteContact: [1],
  createContactMemory: [1, "Likes tea"],
  deleteContactMemory: [1, 2],
  linkIdentity: ["discord:alice", 1],
  batchLinkIdentities: [[{ identifier: "discord:alice", contactId: 1 }]],
  unlinkIdentity: ["discord:alice"],
  createManualEvent: [{ timestamp: "2026-01-01T00:00:00Z", title: "Lunch" }],
  updateManualEvent: [1, {}],
  deleteManualEvent: [1],
  saveJournalAnswer: ["2026-01-01", "Question?", "Answer", 0, "open"],
  saveJournalReflection: ["2026-01-01", "Answer"],
  createTransportEvent: [transport],
  updateTransportEvent: [1, {}],
  skipIdentityApi: ["discord:alice", "discord"],
  unskipIdentityApi: ["discord:alice", "discord"],
  refreshCache: [],
  describeAttachment: [1, {}],
  retryAttachmentDescriptions: [],
  createEvalCaseApi: [{}],
  deleteEvalCaseApi: [1],
  addEvalQueryApi: [1, "hello"],
  deleteEvalQueryApi: [1],
  addEvalExpectationApi: [1, {}],
  updateEvalExpectationApi: [1, {}],
  deleteEvalExpectationApi: [1],
  saveJudgementApi: [{}],
  reviewGmailSearch: ["1", "review", signal],
  disconnectGmail: [],
  connectGoogle: ["gmail", undefined, signal],
  editTranscript: [1, {}],
  chooseTranscript: [1, 2, 1, null],
  estimateTranscription: [1, [], signal],
  requestTranscription: [1, "quote", [], false, "original", "engine", null],
  updateT3Integration: [{ action: "disconnect" }],
  updateNetworkSettings: [{}],
  generateRemoteAgentsKey: [false],
  testRemoteAgentsConnection: [],
  trustRemoteAgentsHost: ["SHA256:example"],
  saveSecret: ["EXAMPLE", null, null],
  updateSyncSourceConfiguration: ["spotify", {}],
  saveInboxSource: [{ name: "example", fields: {} }],
  triggerSyncSource: ["spotify"],
  checkClaudeDownload: [signal],
  collectClaudeExport: [{ source: "claude", account: "personal", parts: [], expires: 0 }, signal, () => {}],
  uploadInboxFile: [{ file: new File(["x"], "export.zip"), source: "claude", parser: "claude" }],
  previewBankStatement: [{ files: [new File(["x"], "statement.csv")], source: null, layout: null, table: null }, signal],
  importBankStatement: [{ files: [new File(["x"], "statement.csv")], source: "bank", layout: null, table: null }, { added: 1, corrected: 0, balance: { status: "none" } }],
  createMcpToken: [{ label: "Example", read_only: true, tailnet_only: true }],
  revokeMcpToken: [1],
  deleteMcpCheckpoint: ["example"],
  excludeFromTopLists: [{}],
  includeInTopLists: [1],
  setExcludePrivateSessions: [true],
  updateMemoryNote: ["", "note", {}],
  deleteMemoryNote: ["", "note"],
  restoreMemoryVersion: [1],
  importClaudeMemory: [new File(["{}"], "memories.json")],
  setProjectUsesAccountMemory: ["example", true],
};

const requests = { ...reads, ...changes };

const NOT_REQUESTS = [
  "ApiError", "SyncSourceConfigurationError", "InboxSourceSaveError", "parseApiJson", "signalAuthRequired",
  "createTimelineEventCursor", "resolveConversationRangeExportRequest", "isJobTerminal",
  "waitForJob", "uploadSizeError",
];
/** These replace the server's reason with a sentence of their own. */
const OWN_MESSAGE = ["connectGoogle", "disconnectGmail"];

function send(name: string, args = requests[name] ?? []): Promise<unknown> {
  return (api[name as keyof typeof api] as (...args: unknown[]) => Promise<unknown>)(...args);
}

describe("failed API requests", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("has a row for every request function", () => {
    const functions = Object.entries(api).filter(([, value]) => typeof value === "function").map(([name]) => name);
    expect(functions.filter((name) => !NOT_REQUESTS.includes(name)).sort()).toEqual(Object.keys(requests).sort());
  });

  it.each(Object.keys(requests))("%s throws the server's reason", async (name) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ error: "Synthetic outage" }, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(send(name)).rejects.toThrow(OWN_MESSAGE.includes(name) ? /^Couldn’t / : "Synthetic outage");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect((init?.method ?? "GET") === "GET").toBe(name in reads);
    // An argument in the wrong place.
    expect(decodeURIComponent(String(url))).not.toMatch(/\[object |undefined|NaN/);
  });

  // Functions whose arguments choose another endpoint or method.
  it.each([
    ["fetchSearch", [{}, undefined, { signal }], "GET", "/api/recent"],
    ["fetchSearch", [{ location: "Park" }, undefined, { signal }], "GET", "/api/location"],
    ["fetchSearch", [{ contact: "1" }, undefined, { signal }], "GET", "/api/contacts/1/events"],
    ["conversationSubscription", ["discord", "1", { target: { project: { id: "p", title: "P" }, chat: { id: "c", title: "C" } } }], "POST", "conversationId=1"],
    ["conversationSubscription", ["discord", "1", { stop: "2" }], "DELETE", "conversationId=1"],
    ["filterFollow", ["1", "DELETE", signal], "DELETE", "id=1"],
    ["scribeVocabulary", [undefined, signal, { action: "delete", id: 1, revision: 1 }], "POST", "/api/transcription/vocabulary"],
    ["saveSecret", ["EXAMPLE", "value", null], "PUT", "/api/secrets/EXAMPLE"],
    ["saveInboxSource", [{ name: "example", fields: {}, expectedUpdatedAt: "v1" }], "PATCH", "/api/inbox/sources/example"],
    ["uploadInboxFile", [{ file: new File(["{}"], "Timeline.json"), source: "location", parser: "google-timeline" }], "PUT", "/api/inbox/upload"],
  ])("%s with %j throws the server's reason", async (name, args, method, path) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ error: "Synthetic outage" }, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(send(name, args)).rejects.toThrow("Synthetic outage");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toContain(path);
    expect(init?.method ?? "GET").toBe(method);
  });

  it.each(Object.keys(requests))("%s throws a readable error when the reply is not JSON", async (name) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<h1>Bad Gateway</h1>", { status: 502 })));
    await expect(send(name)).rejects.toThrow(/^(?!.*(JSON|Unexpected token|undefined)).+/);
  });
});

describe("parseApiJson", () => {
  it("prefers the readable message over a code, and keeps the status and body", async () => {
    const body = { error: "filename_in_use", message: "Rename the file." };
    const error = await api.parseApiJson(Response.json(body, { status: 409 }), "Upload failed").catch((cause) => cause);
    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ message: "Rename the file.", status: 409, body, explained: true });
  });

  it("uses our own words when the server could not explain the failure", async () => {
    const reply = Response.json({ error: UNEXPECTED_ERROR }, { status: 500 });
    const error = await api.parseApiJson(reply, "Failed to save answer").catch((cause) => cause);
    expect(error).toMatchObject({ message: "Failed to save answer", status: 500, explained: false });
  });

  it("returns a successful reply that carries an error as data", async () => {
    await expect(api.parseApiJson(Response.json({ error: "T3 is offline" }), "Failed")).resolves.toEqual({ error: "T3 is offline" });
  });

  it("rejects a successful reply that is not JSON", async () => {
    await expect(api.parseApiJson(new Response("<!doctype html>"), "Failed to load")).rejects.toThrow("Failed to load");
  });
});

describe("waitForJob", () => {
  afterEach(() => vi.unstubAllGlobals());
  const outage = () => Response.json({ error: "Synthetic outage" }, { status: 503 });

  it("rides out a brief outage", async () => {
    const job = { id: 1, status: "succeeded" };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ job: { ...job, status: "running" } }))
      .mockResolvedValueOnce(outage())
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(Response.json({ job })));
    const onUpdate = vi.fn();
    await expect(api.waitForJob(1, { intervalMs: 0, onUpdate })).resolves.toEqual(job);
    expect(onUpdate).toHaveBeenCalledTimes(2);
  });

  it("passes on an error from the caller's own update", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ job: { id: 1, status: "running" } })));
    const onUpdate = () => { throw new Error("Update failed"); };
    await expect(api.waitForJob(1, { intervalMs: 0, onUpdate })).rejects.toThrow("Update failed");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("gives up when the service stays unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => outage()));
    await expect(api.waitForJob(1, { intervalMs: 0 })).rejects.toThrow("Synthetic outage");
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it.each([
    ["on a job that does not exist", () => Response.json({ error: "Job not found" }, { status: 404 })],
    ["on a reply without a job", () => Response.json({})],
  ])("gives up at once %s", async (_case, reply) => {
    vi.stubGlobal("fetch", vi.fn(async () => reply()));
    await expect(api.waitForJob(1, { intervalMs: 0 })).rejects.toThrow("Job 1 not found");
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("missing records", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["fetchContact", "fetchDiscordServer", "fetchEvent", "fetchJob"])("%s resolves to null on a 404", async (name) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Not found" }, { status: 404 })));
    await expect(send(name)).resolves.toBeNull();
  });
});
