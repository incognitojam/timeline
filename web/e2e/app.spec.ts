import { expect, test, type Locator, type Page } from "@playwright/test";
import type { AttachmentListItem, InboxSourceInfo, SyncSourceInfo } from "../src/lib/api";
import { MOBILE_NAV_ITEMS, NAV_ITEMS } from "../src/lib/routes";
import type { TimelineEvent } from "../src/lib/types";

test.describe.configure({ mode: "parallel" });

const chartSweep = process.env.PLAYWRIGHT_CHART_SWEEP ?? "smoke";
if (chartSweep !== "smoke" && chartSweep !== "full") {
  throw new Error("PLAYWRIGHT_CHART_SWEEP must be smoke or full");
}

const TEST_DATE = "2025-01-15";

function conversationEvent(
  id: number,
  timestamp: string,
  person: "alice" | "bob",
  content: string | null,
  overrides: Partial<TimelineEvent> = {},
): TimelineEvent {
  return {
    id,
    source: "discord",
    source_id: `message-${id}`,
    source_account: "example",
    type: "message:group",
    timestamp,
    end_timestamp: null,
    duration_ms: null,
    title: "Study Group",
    content,
    latitude: null,
    longitude: null,
    location_name: null,
    people: JSON.stringify([`discord:${person}`]),
    tags: null,
    raw_data: "{}",
    imported_at: timestamp,
    import_batch: "playwright-conversation",
    conversation_id: "study-group",
    ...overrides,
  };
}

const conversationEvents = [
  conversationEvent(1001, "2025-01-15T09:00:00.000Z", "alice", "Morning! Are we still meeting at the library?"),
  conversationEvent(1002, "2025-01-15T09:01:00.000Z", "alice", "I can bring the notes from last week."),
  conversationEvent(1003, "2025-01-15T09:04:00.000Z", "bob", "Yes — the quiet room is booked for ten.", {
    version_count: 1,
    raw_data: JSON.stringify({
      reactions: [{ emoji: { name: "👍" }, count: 3, users: [{ id: "alice", name: "Alice" }] }],
    }),
  }),
  conversationEvent(1004, "2025-01-15T09:06:00.000Z", "alice", "Perfect, I’ll meet you there.", {
    replied_to: {
      event_id: 1003,
      conversation_id: "study-group",
      author_name: "Bob",
      content: "Yes — the quiet room is booked for ten.",
      has_attachment: false,
    },
  }),
  conversationEvent(1005, "2025-01-15T09:12:00.000Z", "bob", null, {
    type: "message:group:forward",
    raw_data: JSON.stringify({
      message_snapshots: [{ message: { content: "The reading list is in the shared folder." } }],
    }),
  }),
  conversationEvent(1006, "2025-01-15T09:16:00.000Z", "alice", "[photo]", {
    type: "message:group:photo",
  }),
  conversationEvent(1008, "2025-01-15T09:25:00.000Z", "alice", null, {
    type: "message:group:call",
    raw_data: JSON.stringify({
      call: { participants: ["alice"], ended_timestamp: "2025-01-15T09:25:12.000Z" },
    }),
  }),
  conversationEvent(1009, "2025-01-15T09:30:00.000Z", "bob", "I removed the old room number so nobody gets lost.", {
    source_deleted_observed_at: "2025-01-15T11:00:00.000Z",
  }),
];

function searchEvent(
  id: number,
  source: string,
  type: string,
  timestamp: string,
  title: string,
  content: string,
): TimelineEvent {
  return {
    id,
    source,
    source_id: `search-${id}`,
    source_account: "example",
    type,
    timestamp,
    end_timestamp: null,
    duration_ms: null,
    title,
    content,
    latitude: null,
    longitude: null,
    location_name: null,
    people: null,
    tags: null,
    raw_data: "{}",
    imported_at: timestamp,
    import_batch: "playwright-search",
    conversation_id: null,
  };
}

const searchEvents = [
  searchEvent(
    2001,
    "google-calendar",
    "event",
    "2025-01-15T10:00:00.000Z",
    "Library study session",
    "Quiet room on the second floor",
  ),
  searchEvent(
    2002,
    "google-search",
    "google:search",
    "2025-01-14T18:42:00.000Z",
    "Search",
    "city library winter opening hours",
  ),
  searchEvent(
    2003,
    "google-keep",
    "note:list",
    "2025-01-12T09:15:00.000Z",
    "Library reading list",
    "The Left Hand of Darkness, Kindred, Piranesi",
  ),
];

const timelineSourceIconEvents = [
  searchEvent(
    2101,
    "youtube",
    "youtube:watch",
    "2025-01-15T09:05:00.000Z",
    "How suspension bridges stay standing",
    "Example Engineering",
  ),
  searchEvent(
    2102,
    "manual",
    "note",
    "2025-01-15T09:25:00.000Z",
    "Bring a notebook",
    "Sketch the key ideas after the talk.",
  ),
  searchEvent(
    2103,
    "spotify",
    "listen:track",
    "2025-01-15T09:45:00.000Z",
    "Night Drive",
    "Night Drive by Example Artist",
  ),
  searchEvent(
    2104,
    "example-source",
    "bookmark",
    "2025-01-15T10:05:00.000Z",
    "Reading list",
    "A source without a registered icon uses the neutral fallback.",
  ),
];

function attachmentItem(
  id: number,
  asset: string,
  source: string,
  timestamp: string,
  description: string,
): AttachmentListItem {
  return {
    id,
    eventId: id - 1_000,
    source,
    filename: `${asset}.jpg`,
    mimeType: "image/jpeg",
    fileSize: id * 1_000,
    width: 1_600,
    height: 1_200,
    durationMs: null,
    storagePath: `playwright/${asset}.svg`,
    thumbhash: null,
    contentHash: `attachment-${id}`,
    status: "stored",
    timestamp,
    description,
    descriptionModel: "example/vision-small",
  };
}

const attachmentItems = [
  attachmentItem(
    3001,
    "coastal-path",
    "discord",
    "2025-01-15T11:30:00.000Z",
    "A winding coastal path beside blue water",
  ),
  attachmentItem(
    3002,
    "market-stall",
    "facebook",
    "2025-01-15T10:15:00.000Z",
    "Colourful fruit arranged at a market stall",
  ),
  attachmentItem(
    3003,
    "mountain-lake",
    "instagram",
    "2025-01-14T16:00:00.000Z",
    "A still lake beneath purple mountains",
  ),
  attachmentItem(
    3004,
    "desk-plants",
    "discord",
    "2025-01-13T13:20:00.000Z",
    "House plants casting shadows across a desk",
  ),
  attachmentItem(
    3005,
    "evening-train",
    "sms",
    "2025-01-12T19:45:00.000Z",
    "A train crossing the landscape at sunset",
  ),
  attachmentItem(
    3006,
    "ceramic-cups",
    "facebook",
    "2025-01-11T12:00:00.000Z",
    "Handmade ceramic cups on a wooden shelf",
  ),
  attachmentItem(
    3007,
    "garden-gate",
    "discord",
    "2025-01-10T08:35:00.000Z",
    "A green gate opening into a flower garden",
  ),
  attachmentItem(
    3008,
    "city-lights",
    "instagram",
    "2025-01-09T21:10:00.000Z",
    "City lights reflected in the river at night",
  ),
] satisfies AttachmentListItem[];

const attachmentMedia: Record<string, string> = {
  "/api/media/playwright/coastal-path.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#8fc7d8"/><path d="M0 245L115 180l90 55 88-92 107 84v173H0z" fill="#486b63"/><path d="M0 305c115-68 174-31 260-112 34-32 76-41 140-24v231H0z" fill="#d8b878"/><path d="M122 400c14-82 57-115 134-164" fill="none" stroke="#f4e9c9" stroke-width="25"/>
    </svg>`,
  "/api/media/playwright/market-stall.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#27334b"/><path d="M45 115h310l-28-58H73z" fill="#eab464"/><path d="M64 115h272v228H64z" fill="#89543d"/><g fill="#f17c67"><circle cx="122" cy="238" r="34"/><circle cx="184" cy="230" r="31"/></g><g fill="#e6c653"><circle cx="251" cy="232" r="32"/><circle cx="290" cy="277" r="29"/></g><path d="M85 318h230" stroke="#e9d9b5" stroke-width="18"/>
    </svg>`,
  "/api/media/playwright/mountain-lake.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#d5b4ce"/><circle cx="310" cy="80" r="38" fill="#f7dda5"/><path d="M0 245L116 104l72 92 68-126 144 175z" fill="#675978"/><path d="M0 245h400v155H0z" fill="#557e88"/><path d="M0 310c95-30 165 25 247-10 64-27 103-20 153-4" fill="none" stroke="#8db7b5" stroke-width="16"/>
    </svg>`,
  "/api/media/playwright/desk-plants.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#e7d3b0"/><path d="M0 282h400v118H0z" fill="#8c5f47"/><path d="M182 290h86l-12 78h-62z" fill="#bd7256"/><g fill="#53765b"><ellipse cx="210" cy="225" rx="33" ry="72" transform="rotate(-34 210 225)"/><ellipse cx="258" cy="220" rx="30" ry="76" transform="rotate(30 258 220)"/><ellipse cx="235" cy="178" rx="27" ry="73"/></g><path d="M38 282L250 45M112 282L320 50" stroke="#9f8d73" stroke-width="12" opacity=".32"/>
    </svg>`,
  "/api/media/playwright/evening-train.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#dd765f"/><circle cx="305" cy="94" r="45" fill="#ffd27d"/><path d="M0 230l120-80 90 70 90-100 100 110v170H0z" fill="#513f55"/><path d="M-20 291h440" stroke="#272838" stroke-width="22"/><path d="M62 215h260v83H62z" fill="#e4c6a1"/><g fill="#5b7890"><rect x="84" y="235" width="48" height="30"/><rect x="151" y="235" width="48" height="30"/><rect x="218" y="235" width="48" height="30"/></g><circle cx="112" cy="307" r="21" fill="#24232d"/><circle cx="272" cy="307" r="21" fill="#24232d"/>
    </svg>`,
  "/api/media/playwright/ceramic-cups.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#97a99c"/><path d="M0 304h400v96H0z" fill="#795848"/><path d="M80 160h92v130H80z" fill="#d78e71"/><path d="M172 188h31c42 0 42 62 0 62h-31" fill="none" stroke="#d78e71" stroke-width="22"/><path d="M230 190h92v100h-92z" fill="#e9d5a6"/><path d="M322 207h20c34 0 34 48 0 48h-20" fill="none" stroke="#e9d5a6" stroke-width="18"/>
    </svg>`,
  "/api/media/playwright/garden-gate.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#a9c9a6"/><g fill="#f2b5b0"><circle cx="66" cy="90" r="28"/><circle cx="332" cy="125" r="31"/><circle cx="74" cy="316" r="35"/></g><g fill="#f2d48b"><circle cx="115" cy="128" r="23"/><circle cx="315" cy="300" r="34"/></g><path d="M140 95h120v305H140z" fill="#416957"/><path d="M161 95v305M200 95v305M239 95v305" stroke="#9cc09e" stroke-width="9"/><path d="M140 188h120M140 292h120" stroke="#9cc09e" stroke-width="12"/>
    </svg>`,
  "/api/media/playwright/city-lights.svg": `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <rect width="400" height="400" fill="#18243d"/><circle cx="312" cy="72" r="30" fill="#e8dcaa"/><path d="M28 100h65v183H28zM105 155h74v128h-74zM192 78h74v205h-74zM280 135h92v148h-92z" fill="#324661"/><g fill="#e9ba69"><path d="M45 128h12v18H45zM68 128h12v18H68zM45 168h12v18H45zM215 108h14v20h-14zM239 108h14v20h-14zM304 166h15v21h-15zM335 166h15v21h-15z"/></g><path d="M0 283h400v117H0z" fill="#263e54"/><path d="M40 310h300M92 348h250" stroke="#d7a558" stroke-width="9" opacity=".48"/>
    </svg>`,
};

const syncHistoryEntry = {
  id: 1,
  job_id: null,
  source: "discord",
  started_at: "2025-01-15 11:45:00",
  finished_at: "2025-01-15 11:45:04",
  success: 1,
  skipped: 0,
  events_added: 12,
  events_updated: 3,
  error: null,
  duration_ms: 4_200,
  metadata: JSON.stringify({ channels: 3 }),
};

const healthStats = {
  dateRange: { start: "2025-01-01", end: "2025-01-31" },
  sleep: {
    avgDuration: 27_000_000,
    avgEfficiency: 90,
    avgBedtime: 22.5,
    avgWakeTime: 6.5,
    avgScore: 82,
    nightsTracked: 3,
    byDay: [
      {
        date: "2025-01-13",
        duration: 26_100_000,
        efficiency: 88,
        startTime: "2025-01-12T22:45:00.000Z",
        endTime: "2025-01-13T06:00:00.000Z",
        score: 78,
      },
      {
        date: "2025-01-14",
        duration: 27_000_000,
        efficiency: 90,
        startTime: "2025-01-13T22:30:00.000Z",
        endTime: "2025-01-14T06:00:00.000Z",
        score: 82,
      },
      {
        date: "2025-01-15",
        duration: 27_900_000,
        efficiency: 92,
        startTime: "2025-01-14T22:15:00.000Z",
        endTime: "2025-01-15T06:00:00.000Z",
        score: 86,
      },
    ],
    naps: [],
  },
  heart: {
    avgRestingHR: 61,
    byDay: [
      { date: "2025-01-13", restingHR: 63 },
      { date: "2025-01-14", restingHR: 61 },
      { date: "2025-01-15", restingHR: 59 },
    ],
    rollingBaseline: [],
  },
  hrv: {
    avgRmssd: 45,
    byDay: [
      { date: "2025-01-13", rmssd: 41 },
      { date: "2025-01-14", rmssd: 45 },
      { date: "2025-01-15", rmssd: 49 },
    ],
    rollingBaseline: [],
  },
  activity: {
    avgSteps: 8_000,
    totalSteps: 24_000,
    daysTracked: 3,
    byDay: [
      { date: "2025-01-13", steps: 6_500 },
      { date: "2025-01-14", steps: 8_000 },
      { date: "2025-01-15", steps: 9_500 },
    ],
  },
  spo2: {
    avgValue: 97.4,
    byDay: [
      { date: "2025-01-13", value: 97.1 },
      { date: "2025-01-14", value: 97.4 },
      { date: "2025-01-15", value: 97.7 },
    ],
    rollingBaseline: [],
  },
  weight: {
    latest: 70.2,
    change: -0.3,
    measurements: 2,
    byDay: [
      { date: "2025-01-13", weight: 70.5 },
      { date: "2025-01-15", weight: 70.2 },
    ],
  },
};

const healthYearStats = {
  ...healthStats,
  dateRange: { start: "2025-09-01", end: "2026-08-12" },
  sleep: {
    ...healthStats.sleep,
    nightsTracked: 12,
    byDay: [
      { date: "2025-09-15", duration: 25_200_000, efficiency: 88, score: 78 },
      { date: "2025-10-15", duration: 25_920_000, efficiency: 89, score: 79 },
      { date: "2025-11-15", duration: 26_640_000, efficiency: 90, score: 80 },
      { date: "2025-12-15", duration: 27_360_000, efficiency: 91, score: 81 },
      { date: "2026-01-15", duration: 26_280_000, efficiency: 89, score: 80 },
      { date: "2026-02-15", duration: 27_000_000, efficiency: 90, score: 82 },
      { date: "2026-03-15", duration: 27_720_000, efficiency: 91, score: 83 },
      { date: "2026-04-15", duration: 28_440_000, efficiency: 92, score: 84 },
      { date: "2026-05-15", duration: 27_900_000, efficiency: 91, score: 83 },
      { date: "2026-06-15", duration: 27_180_000, efficiency: 90, score: 82 },
      { date: "2026-07-15", duration: 26_820_000, efficiency: 89, score: 81 },
      { date: "2026-08-15", duration: 26_460_000, efficiency: 88, score: 80 },
    ],
  },
};

const apiResponses = {
  "/api/auth/status": {
    authenticated: true,
    authEnabled: false,
  },
  "/api/stats": {
    total_events: 0,
    sources: [],
    date_range: { earliest: null, latest: null },
  },
  "/api/search": {
    events: searchEvents,
    count: searchEvents.length,
    nextCursor: null,
  },
  "/api/attachments": {
    attachments: attachmentItems,
    nextCursor: null,
  },
  "/api/status/indexing": {
    embeddings: { state: "power", lastRun: "2025-01-09T15:20:00Z" },
    descriptions: { state: "off", lastRun: "2025-01-08T12:00:00Z" },
    indexImages: true, windowSource: null, msPerDescription: 3200,
    totals: { texts: 38420, indexed: 760, windows: 0, missing: 42, failed: 0 }, windowProgress: null,
    imageProgress: { indexed: 760, remaining: 26, missing: 42, failed: 0 },
    checked: 422, changed: 13, remaining: 0, imagesRemaining: 26,
  },
  "/api/attachments/stats": {
    total: 1_284,
    byStatus: { pending: 3, stored: 1_278, failed: 2, unrecoverable: 1 },
    distinctHashes: 1_196,
    descriptionEligibleHashes: 842,
    describedHashes: 731,
    needingDescription: 104,
    descriptionFailures: { missing: 3, failed: 4 },
    byModel: [
      { model: "example/vision-small", count: 604 },
      { model: "example/vision-large", count: 127 },
    ],
    bySource: [
      { source: "discord", count: 438 },
      { source: "facebook", count: 361 },
      { source: "instagram", count: 176 },
      { source: "recall", count: 200 },
      { source: "sms", count: 109 },
    ],
  },
  "/api/attachments/description-history": {
    points: [
      {
        date: "2024-10-01",
        queueDepth: 212,
        descriptionEligibleHashes: null,
        describedHashes: null,
        described: 15,
        skipped: 2,
        failed: 1,
        runs: 1,
        failedRuns: 0,
        deferredRuns: 0,
      },
      {
        date: "2024-11-01",
        queueDepth: 191,
        descriptionEligibleHashes: null,
        describedHashes: null,
        described: 22,
        skipped: 1,
        failed: 0,
        runs: 2,
        failedRuns: 0,
        deferredRuns: 0,
      },
      {
        date: "2024-12-01",
        queueDepth: 155,
        descriptionEligibleHashes: 830,
        describedHashes: 686,
        described: 37,
        skipped: 3,
        failed: 2,
        runs: 2,
        failedRuns: 1,
        deferredRuns: 0,
      },
      {
        date: "2025-01-01",
        queueDepth: 128,
        descriptionEligibleHashes: 838,
        describedHashes: 711,
        described: 28,
        skipped: 2,
        failed: 0,
        runs: 2,
        failedRuns: 0,
        deferredRuns: 1,
      },
      {
        date: "2025-01-15",
        queueDepth: 111,
        descriptionEligibleHashes: 842,
        describedHashes: 731,
        described: 21,
        skipped: 1,
        failed: 1,
        runs: 1,
        failedRuns: 0,
        deferredRuns: 0,
      },
    ],
  },
  "/api/day": {
    date: TEST_DATE,
    centerTimestamp: `${TEST_DATE}T12:00:00.000Z`,
    events: [],
    attachments: {},
    summary: {
      totalEvents: 0,
      bySource: [],
      byType: [],
      timeRange: { earliest: null, latest: null },
    },
  },
  [`/api/day/${TEST_DATE}/health`]: {
    healthMetrics: {},
    outOfRangeCount: 0,
    totalMetricCount: 0,
  },
  "/api/day/2025-01-14/health": {
    healthMetrics: {},
    outOfRangeCount: 0,
    totalMetricCount: 0,
  },
  "/api/timeline/date-index": {
    dates: [
      {
        date: "2025-01-14",
        eventCount: 24,
      },
      {
        date: "2025-01-13",
        eventCount: 8,
      },
      // Far enough back to put a second month divider in the sidebar.
      {
        date: "2024-12-20",
        eventCount: 3,
      },
    ],
  },
  "/api/settings/network": {
    blockedNetworks: ["iPhone", "Train WiFi"],
  },
  "/api/transcription/status": {
    key: { name: "ELEVENLABS_API_KEY", label: "Key", description: "Your ElevenLabs API key, sent only to api.elevenlabs.io.", source: null, updatedAt: null, origin: null },
    balance: null,
    balanceError: null,
  },
  "/api/releases/latest": {
    latest: {
      version: "0.9.0",
      url: "https://github.com/example/timeline/releases/tag/v0.9.0",
      publishedAt: "2025-01-14T12:00:00Z",
      notes: "## Changes\n\n- Faster timeline searches.\n- Clearer capture status.",
      downloadUrl: "https://github.com/example/timeline/releases/download/v0.9.0/Timeline-0.9.0-macos-arm64.dmg",
    },
    comparison: "update-available",
    checkedAt: "2025-01-15T12:00:00Z",
  },
  "/api/status": {
    service: {
      uptime: 14_400,
      startedAt: "2025-01-15T08:00:00.000Z",
      version: {
        version: "0.8.1",
        build: "10",
        commit: "1111111",
        commitFull: "1111111111111111111111111111111111111111",
        message: "Package the Timeline service",
        branch: "main",
        builtAt: "2025-01-15T07:30:00.000Z",
      },
    },
    freshness: [],
    database: {
      status: "ok",
      eventCount: 24,
    },
    scheduler: {
      enabled: true,
      sources: [
        {
          source: "discord",
          description: "Import Discord messages and reactions",
          enabled: true,
          isRunning: false,
          intervalMs: 3_600_000,
          lastRun: {
            time: "2025-01-15T11:45:00.000Z",
            success: true,
            skipped: false,
            skipReason: null,
            interrupted: false,
            isRunning: false,
            eventsAdded: 12,
            eventsUpdated: 3,
            error: null,
            durationMs: 4_200,
          },
          nextRunAt: "2025-01-15T12:45:00.000Z",
        },
      ],
    },
    inbox: {
      enabled: true,
      watchedDirs: ["/tmp/timeline-inbox"],
      sources: [
        {
          source: "discord",
          filesProcessed: 2,
          totalSize: 2_048,
          totalEvents: 24,
          lastProcessed: "2025-01-15 11:45:00",
          lastDetectedType: "discord",
        },
      ],
    },
    queue: [],
  },
  "/api/sync/sources": {
    sources: [
      {
        name: "discord",
        description: "Import Discord messages and reactions",
        configured: true,
        enabled: true,
        interval: "1h",
        effectiveInterval: "1h",
        effectiveIntervalMs: 3_600_000,
        defaultInterval: "30m",
        settings: {},
        settingsSchema: [],
        secrets: [],
      },
    ],
  },
  "/api/status/sync-history": {
    entries: [syncHistoryEntry],
    count: 1,
  },
  "/api/inbox/sources": {
    imported: true,
    ignoredTomlSections: false,
    reloadError: null,
    basePath: "/srv/timeline-inbox",
    archivePath: null,
    watchEnabled: true,
    parsers: [
      { name: "sms-backup-restore", label: "SMS Backup & Restore", account: "required", accountFormat: false, defaultPatterns: ["*.xml"], tokenEligible: true },
    ],
    sources: [
      {
        name: "phone-sms",
        type: "local",
        local: "phone-sms",
        remote: null,
        parser: "sms-backup-restore",
        account: "example",
        patterns: ["*.xml"],
        enabled: true,
        folder: "/srv/timeline-inbox/phone-sms",
        updatedAt: "2026-01-01T00:00:00.000Z",
        accountLocked: true,
      },
    ],
  },
  "/api/contacts": {
    contacts: [
      {
        id: 1,
        display_name: "Alice",
        notes: null,
        date_of_birth: null,
        hidden: 0,
        is_self: 1,
        created_at: "2025-01-01T09:00:00.000Z",
        updated_at: "2025-01-15T09:00:00.000Z",
        identityCount: 2,
        eventCount: 18,
        avatarUrl: null,
      },
    ],
  },
  "/api/contacts/1": {
    contact: {
      id: 1,
      display_name: "Alice",
      notes: "Met through the local book club.",
      date_of_birth: "1990-01-01",
      hidden: 0,
      is_self: 1,
      created_at: "2025-01-01T09:00:00.000Z",
      updated_at: "2025-01-15T09:00:00.000Z",
    },
    identities: [
      {
        id: 1,
        platform: "discord",
        platform_id: "alice_example",
        display_name: "Alice",
        username: "alice_example",
        contact_id: 1,
        skipped: 0,
        first_seen: "2024-06-01T09:00:00.000Z",
        last_seen: "2025-01-15T10:30:00.000Z",
        avatar_url: null,
      },
      {
        id: 2,
        platform: "email",
        platform_id: "alice@example.com",
        display_name: "Alice",
        username: null,
        contact_id: 1,
        skipped: 0,
        first_seen: "2024-06-01T09:00:00.000Z",
        last_seen: "2025-01-15T10:30:00.000Z",
        avatar_url: null,
      },
    ],
    avatarUrl: null,
    memories: [
      {
        id: 1,
        contact_id: 1,
        content: "Enjoys science fiction novels.",
        created_at: "2025-01-10T09:00:00.000Z",
      },
    ],
  },
  "/api/contacts/1/events": {
    events: [],
    count: 0,
    nextCursor: null,
  },
  "/api/contacts/1/suggestions": {
    suggestions: [],
    count: 0,
  },
  "/api/contacts/1/spotify-summary": {
    summary: null,
  },
  "/api/contacts/1/conversations": {
    conversations: [],
  },
  "/api/identities/unlinked": {
    identities: [],
  },
  "/api/identities/skipped": {
    identities: [],
  },
  "/api/identities/link-suggestions": {
    suggestions: [],
  },
  "/api/conversations": {
    conversations: [
      {
        source: "discord",
        sourceAccount: "example",
        conversationId: "study-group",
        title: "Study Group",
        messageCount: 24,
        firstMessage: "2025-01-15T09:00:00.000Z",
        lastMessage: "2025-01-15T10:30:00.000Z",
      },
    ],
    total: 1,
  },
  "/api/conversations/sources": {
    sources: ["discord"],
  },
  "/api/conversation": {
    title: "Study Group",
    events: [...conversationEvents].reverse(),
    attachments: {},
    nextCursor: null,
    participants: {
      "discord:alice": { name: "Alice", contactId: 1, avatarUrl: null },
      "discord:bob": { name: "Bob", contactId: null, avatarUrl: null },
    },
    server: { source: "discord", id: "example-server", name: "Example University" },
  },
  "/api/discord/subscription": { direct: true, rows: [] },
  // No Refresh button, so conversation shots stay the same.
  "/api/conversation/refresh": { refreshable: false, reason: "Conversations from this source can't be refreshed one at a time" },
  "/api/conversation/stats": {
    totalMessages: conversationEvents.length,
    firstMessage: conversationEvents[0]?.timestamp,
    lastMessage: conversationEvents.at(-1)?.timestamp,
    firstEventId: conversationEvents[0]?.id,
    lastEventId: conversationEvents.at(-1)?.id,
    participants: [
      { identifier: "discord:alice", name: "Alice", contactId: 1, count: 4 },
      { identifier: "discord:bob", name: "Bob", contactId: null, count: 4 },
    ],
    attachmentCount: 0,
    activityByMonth: [{ month: "2025-01", count: conversationEvents.length }],
    titles: [],
    tokenUsage: null,
  },
  "/api/health/stats": healthStats,
  "/api/health/biomarkers": {
    biomarkers: [],
  },
  "/api/playlists": {
    playlists: [
      {
        playlistId: "focus-mix",
        name: "Focus Mix",
        imageUrl: null,
        latestCount: 128,
        latestDate: "2025-01-15",
        firstDate: "2024-01-15",
        createdDate: "2023-06-01",
        observations: 3,
        series: [
          { date: "2024-01-15", count: 100 },
          { date: "2024-07-15", count: 115 },
          { date: "2025-01-15", count: 128 },
        ],
      },
      {
        playlistId: "weekend-drive",
        name: "Weekend Drive",
        imageUrl: null,
        latestCount: 64,
        latestDate: "2025-01-14",
        firstDate: "2024-09-01",
        createdDate: "2024-08-15",
        observations: 2,
        series: [
          { date: "2024-09-01", count: 52 },
          { date: "2025-01-14", count: 64 },
        ],
      },
    ],
  },
  "/api/playlists/focus-mix": {
    playlistId: "focus-mix",
    name: "Focus Mix",
    imageUrl: null,
    createdDate: "2023-06-01",
    observations: [
      { date: "2024-01-15", count: 100, origin: "seed" },
      { date: "2024-07-15", count: 115, origin: "api" },
      { date: "2025-01-15", count: 128, origin: "api" },
    ],
  },
  "/api/music/albums": {
    totalPlays: 12,
    firstPlayedAt: "2025-01-02T09:00:00.000Z",
    lastPlayedAt: "2025-01-15T10:00:00.000Z",
    filter: { exclusions: [], excludePrivateSessions: false },
    albums: [
      ["Daybreak", "Harbour Lights", "#ee7856", "#fada96"],
      ["Halftone", "Quiet Arcade", "#113782", "#6ff3ff"],
      ["Paper Sky", "Mira Vale", "#9b3f8c", "#ffd6cc"],
      ["Solstice", "The Foothills", "#136855", "#baffb4"],
      ["Intervals", "Studio Five", "#4728aa", "#e8c1ff"],
    ].map(([albumName, artistName, base, ink], i) => ({
      rank: i + 1, albumName, artistName,
      eventId: 301 + i,
      imageUrl: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
        <defs><linearGradient id="a" x2="0" y2="1"><stop stop-color="${ink}"/><stop offset="1" stop-color="${base}"/></linearGradient></defs>
        <rect width="100" height="100" fill="url(#a)"/>
        <circle cx="${35 + i*6}" cy="42" r="${24 - i*2}" fill="${ink}"/>
        <path d="M0 57 Q25 ${35+i*8} 50 60T100 56V100H0Z" fill="${base}"/>
        <path d="M0 72 Q42 88 100 52V100H0Z" opacity=".32"/>
      </svg>`)}`,
      lastPlayedAt: "2025-01-15T10:00:00.000Z",
      playCount: [4, 3, 2, 2, 1][i], listeningMs: [16, 18, 8, 6, 3][i] * 60000,
    })),
  },
  "/api/music/rankings": {
    period: "4w",
    periodStart: "2024-12-18T12:00:00.000Z",
    totalPlays: 12,
    listeningMs: 0,
    firstPlayedAt: "2025-01-02T09:00:00.000Z",
    lastPlayedAt: "2025-01-15T10:00:00.000Z",
    topTracks: [
      {
        rank: 1,
        trackName: "Morning Light",
        artistName: "Example Artist",
        albumName: "Daybreak",
        trackUri: "spotify:track:morning-light",
        imageUrl: null,
        playCount: 7,
        listeningMs: 0,
        lastPlayedAt: "2025-01-15T10:00:00.000Z",
        eventId: 201,
        playlists: [],
      },
      {
        rank: 2,
        trackName: "Open Road",
        artistName: "Sample Band",
        albumName: "Sample Album",
        trackUri: "spotify:track:open-road",
        imageUrl: null,
        playCount: 5,
        listeningMs: 0,
        lastPlayedAt: "2025-01-14T18:30:00.000Z",
        eventId: 202,
        playlists: [],
      },
    ],
    topArtists: [
      {
        rank: 1,
        artistName: "Example Artist",
        playCount: 7,
        listeningMs: 0,
        lastPlayedAt: "2025-01-15T10:00:00.000Z",
        latestTrackName: "Morning Light",
        latestTrackUri: "spotify:track:morning-light",
        imageUrl: null,
        eventId: 201,
      },
    ],
    filter: { exclusions: [], excludePrivateSessions: false },
  },
  "/api/music/recent": {
    recent: [
      {
        eventId: 201,
        timestamp: "2025-01-15T10:00:00.000Z",
        trackName: "Morning Light",
        artistName: "Example Artist",
        albumName: "Daybreak",
        trackUri: "spotify:track:morning-light",
        imageUrl: null,
        playlistUri: null,
        playlistName: null,
      },
      {
        eventId: 202,
        timestamp: "2025-01-14T18:30:00.000Z",
        trackName: "Open Road",
        artistName: "Sample Band",
        albumName: "Sample Album",
        trackUri: "spotify:track:open-road",
        imageUrl: null,
        playlistUri: null,
        playlistName: null,
      },
    ],
  },
};

async function mockApi(page: Page): Promise<string[]> {
  const unexpectedRequests: string[] = [];

  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/changes") {
      await route.fulfill({ status: 204 });
      return;
    }
    if (request.method() === "POST" && pathname === "/api/page-timing") {
      await route.fulfill({ status: 204 });
      return;
    }

    const media = attachmentMedia[pathname];
    if (request.method() === "GET" && media !== undefined) {
      await route.fulfill({
        body: media,
        contentType: "image/svg+xml",
      });
      return;
    }
    const response = (apiResponses as Record<string, unknown>)[pathname];

    if (request.method() !== "GET" || response === undefined) {
      unexpectedRequests.push(`${request.method()} ${pathname}`);
      await route.fulfill({
        status: 500,
        json: { error: `Unexpected browser-test request: ${request.method()} ${pathname}` },
      });
      return;
    }

    await route.fulfill({ json: response });
  });

  return unexpectedRequests;
}

async function openApp(
  page: Page,
  path: string,
  options?: { fixedTime?: boolean },
): Promise<string[]> {
  const unexpectedRequests = await mockApi(page);
  if (options?.fixedTime !== false) {
    await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  }
  await page.goto(path);
  return unexpectedRequests;
}

async function expectNavigationLinks(navigation: Locator, items: readonly { path: string }[]): Promise<void> {
  const links = navigation.getByRole("link");
  await expect(links).toHaveCount(items.length);
  const hrefs = await links.evaluateAll((elements) => elements.map((element) => element.getAttribute("href")));
  expect(hrefs.sort()).toEqual(items.map((item) => item.path).sort());
}

async function expectAppReady(page: Page, unexpectedRequests: string[]): Promise<void> {
  await expect(page.getByRole("link", { name: "Timeline home" })).toBeVisible();
  // Every rail destination in the route table is rendered once, however many there are.
  await expectNavigationLinks(page.getByRole("navigation"), NAV_ITEMS.filter((item) => item.rail));
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  expect(unexpectedRequests).toEqual([]);
}

async function expectChartsReady(page: Page): Promise<void> {
  const charts = page.locator("[data-chart]:visible");
  await expect(charts.first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
  await expect.poll(() => charts.evaluateAll((elements) => elements.length > 0 && elements.every((element) => {
    const canvases = [...element.querySelectorAll("canvas")];
    return element.getAttribute("aria-busy") === "false" && canvases.length > 0
      && canvases.every((canvas) => canvas.clientWidth === element.clientWidth && canvas.clientHeight === element.clientHeight);
  })), { message: "Visible charts must finish rendering at their current container size" }).toBe(true);
}

async function expectDisabledHoverStylesStable(button: Locator): Promise<void> {
  const styles = () => button.evaluate((element) => {
    const computed = getComputedStyle(element);
    return {
      backgroundColor: computed.backgroundColor,
      color: computed.color,
    };
  });
  const before = await styles();
  await button.hover();
  await button.evaluate(async (element) => {
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
  });
  expect(await styles()).toEqual(before);
}

test("renders the app", async ({ page }) => {
  expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
  const unexpectedRequests = await openApp(page, `/?date=${TEST_DATE}`);

  await expect(page).toHaveTitle("Wed, 15 Jan 2025 · Timeline");
  await expect(page.getByRole("heading", { name: "Wednesday, 15 January 2025", level: 1 })).toBeVisible();
  await expect(page.getByText("No events for this day")).toBeVisible();
  await expect(page.locator('button[data-date="2025-01-14"]')).toBeVisible();
  await expect(page.locator('button[data-date="2025-01-13"]')).toBeVisible();
  const dateNavigation = page.getByRole("complementary", { name: "Date navigation" });
  await expect(dateNavigation.getByText("January 2025", { exact: true })).toBeVisible();
  await expect(dateNavigation.getByText("December 2024", { exact: true })).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("app-empty-state.png");
});

test("stops the next day button and shortcuts at today", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/");
  const next = page.getByRole("button", { name: "Next day", exact: true });
  const previous = page.getByRole("button", { name: "Previous day", exact: true });
  const today = page.getByRole("heading", { name: "Wednesday, 15 January 2025", level: 1 });
  await expect(next).toBeDisabled();
  for (const key of ["n", "ArrowRight"]) {
    await page.keyboard.press(key);
    await expect(today).toBeVisible();
    await previous.click();
    await expect(next).toBeEnabled();
    await page.keyboard.press(key);
    await expect(next).toBeDisabled();
    await expect(today).toBeVisible();
  }
  await previous.click();
  await next.click();
  await expect(today).toBeVisible();
  await expect(next).toBeDisabled();
  expect(unexpectedRequests).toEqual([]);
});

test("unlocks the next day when the timeline stays open past midnight", async ({ page }) => {
  await page.clock.install({ time: new Date("2025-01-14T23:59:00Z") });
  const unexpectedRequests = await openApp(page, "/", { fixedTime: false });
  const next = page.getByRole("button", { name: "Next day", exact: true });
  await expect(next).toBeDisabled();
  // The clock moves back, so the first midnight timer fires a minute early.
  await page.clock.setSystemTime(new Date("2025-01-14T23:58:00Z"));
  await page.clock.fastForward(60_000);
  await expect(next).toBeDisabled();
  await page.clock.fastForward(60_000);
  await expect(next).toBeEnabled();
  await expect(page.getByRole("heading", { name: "Tuesday, 14 January 2025", level: 1 })).toBeVisible();
  await next.click();
  await expect(page.getByRole("heading", { name: "Wednesday, 15 January 2025", level: 1 })).toBeVisible();
  await expect(next).toBeDisabled();
  expect(unexpectedRequests).toEqual([]);
});

test("unlocks the next day after sleep even if the midnight timer hasn't fired", async ({ page }) => {
  await page.clock.install({ time: new Date("2025-01-14T23:00:00Z") });
  const unexpectedRequests = await openApp(page, "/", { fixedTime: false });
  const next = page.getByRole("button", { name: "Next day", exact: true });
  await expect(next).toBeDisabled();
  await page.clock.setSystemTime(new Date("2025-01-15T08:00:00Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(next).toBeEnabled();
  await page.keyboard.press("n");
  await expect(page.getByRole("heading", { name: "Wednesday, 15 January 2025", level: 1 })).toBeVisible();
  await expect(next).toBeDisabled();
  expect(unexpectedRequests).toEqual([]);
});

test("opens the latest day after the first import", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  const today = "2026-01-15";
  const importedDay = "2026-01-01";
  const track = searchEvent(2105, "spotify", "listen:track", `${importedDay}T10:00:00.000Z`, "Morning Light", "Example Artist");
  let imported = false;
  await page.clock.setFixedTime(new Date(`${today}T12:00:00.000Z`));
  await page.route("**/api/timeline/date-index*", (route) =>
    route.fulfill({ json: { dates: imported ? [{ date: importedDay, eventCount: 1 }] : [] } }),
  );
  await page.route("**/api/day/*/health*", (route) => route.fulfill({ json: apiResponses[`/api/day/${TEST_DATE}/health`] }));
  await page.route((url) => url.pathname === "/api/day", (route) => {
    const date = new URL(route.request().url()).searchParams.get("date") ?? today;
    const events = imported && date === importedDay ? [track] : [];
    return route.fulfill({ json: {
      date, centerTimestamp: `${date}T12:00:00.000Z`, events, attachments: {}, archiveEmpty: !imported,
      summary: events.length ? {
        totalEvents: 1, bySource: [{ source: track.source, count: 1 }], byType: [{ type: track.type, count: 1 }],
        timeRange: { earliest: track.timestamp, latest: track.timestamp },
      } : apiResponses["/api/day"].summary,
    } });
  });
  const inbox = apiResponses["/api/inbox/sources"];
  const parser = {
    ...inbox.parsers[0], name: "spotify-history", label: "Spotify Extended Streaming History", defaultPatterns: ["*.zip"], tokenEligible: false,
  };
  const sources: InboxSourceInfo[] = [];
  await page.route("**/api/inbox/sources", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ...inbox, parsers: [parser], sources } });
    expect(route.request().method()).toBe("POST");
    expect(sources).toHaveLength(0);
    const source = route.request().postDataJSON();
    expect(source).toMatchObject({
      name: expect.stringMatching(/^spotify/), parser: "spotify-history", account: "example", type: "local", enabled: true,
    });
    sources.push({ ...inbox.sources[0], ...source, updatedAt: "v1", folder: `${inbox.basePath}/${source.local}`, accountLocked: false });
    return route.fulfill({ json: sources[0] });
  });
  await page.route("**/api/inbox/accounts?parser=spotify-history", (route) => route.fulfill({ json: { accounts: [] } }));
  let waiting = true;
  let scanned = false;
  await page.route((url) => url.pathname === "/api/jobs", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("source")).toBe(sources[0].name);
    expect(params.get("kind")).toBe("inbox-process");
    return route.fulfill({ json: { jobs: [{ id: 122, source: sources[0].name, kind: "inbox-process", status: "queued" }], count: 1 } });
  });
  await page.route("**/api/jobs/122", (route) => {
    scanned = !waiting;
    return route.fulfill({ json: { job: { id: 122, status: scanned ? "succeeded" : "running" } } });
  });
  await page.route("**/api/inbox/upload", (route) => {
    expect(scanned).toBe(true);
    expect(route.request().method()).toBe("POST");
    expect(route.request().postData()).toContain(`name="source"\r\n\r\n${sources[0].name}`);
    expect(route.request().postData()).toContain('filename="history.zip"');
    expect(route.request().postData()).toContain('name="expectedUpdatedAt"\r\n\r\nv1');
    return route.fulfill({ json: { success: true, message: "Queued", jobId: 123 } });
  });
  let processing = true;
  await page.route("**/api/jobs/123", (route) => {
    if (processing) return route.fulfill({ json: { job: { id: 123, status: "running" } } });
    imported = true;
    return route.fulfill({ json: { job: { id: 123, status: "succeeded", result: {
      filesProcessed: 1, eventsAdded: 1, latestEvent: { id: track.id, date: importedDay },
    } } } });
  });
  await page.route(`**/api/events/${track.id}`, (route) => route.fulfill({ json: { event: track } }));

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Start your timeline" })).toBeVisible();
  await page.getByRole("button", { name: /Spotify/ }).click();
  const account = page.getByLabel("Account label");
  await expect(account).toHaveValue("personal");
  await page.getByLabel("File to upload").setInputFiles({
    name: "history.zip", mimeType: "application/zip", buffer: Buffer.from("Synthetic ZIP"),
  });
  await account.fill("example");
  await page.getByRole("button", { name: "Import file" }).click();
  await expect(page.getByRole("heading", { name: "Importing Spotify…" })).toBeVisible();
  const dialog = page.waitForEvent("dialog");
  const previous = page.getByRole("button", { name: "Previous day", exact: true }).click();
  const prompt = await dialog;
  await prompt.dismiss();
  await previous;
  expect(prompt.message()).toContain("Leave before the upload finishes");
  const processingRequest = page.waitForResponse("**/api/jobs/123");
  waiting = false;
  await processingRequest;
  const leaving = page.waitForEvent("dialog");
  const changeDay = page.getByRole("button", { name: "Previous day", exact: true }).click();
  const leavePrompt = await leaving;
  await leavePrompt.dismiss();
  await changeDay;
  expect(leavePrompt.message()).toContain("Leave before the import finishes");
  processing = false;
  await expect(page.getByRole("heading", { name: "1 event added" })).toBeVisible();
  const view = page.getByRole("link", { name: "View 1 January 2026" });
  await expect(view).toHaveAttribute("href", `/?date=${importedDay}#event-${track.id}`);
  await view.click();
  await expect(page.getByRole("heading", { name: "Thursday, 1 January 2026" })).toBeVisible();
  await expect(page.getByText("Morning Light", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Go to today" }).click();
  await expect(page.getByText("No events for this day")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Start your timeline" })).toHaveCount(0);
  await expectAppReady(page, unexpectedRequests);
});

async function mockTimelineDay(page: Page, events: TimelineEvent[]) {
  await page.route(
    (url) => url.pathname === "/api/day",
    async (route) => {
      await route.fulfill({
        json: {
          date: TEST_DATE,
          centerTimestamp: `${TEST_DATE}T12:00:00.000Z`,
          events,
          attachments: {},
          summary: {
            totalEvents: events.length,
            bySource: events.map((event) => ({ source: event.source, count: 1 })),
            byType: events.map((event) => ({ type: event.type, count: 1 })),
            timeRange: {
              earliest: events[0].timestamp,
              latest: events[events.length - 1].timestamp,
            },
          },
        },
      });
    },
  );
}

test("renders source icons on a populated timeline", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  await mockTimelineDay(page, timelineSourceIconEvents);
  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto(`/?date=${TEST_DATE}`);

  await expect(page.getByText("How suspension bridges stay standing")).toBeVisible();
  await expect(page.getByText("Bring a notebook")).toBeVisible();
  await expect(page.getByText("Night Drive", { exact: true })).toBeVisible();
  await expect(page.getByText("Reading list", { exact: true })).toBeVisible();
  await expect(page.locator(".timeline-section-content .source-icon svg")).toHaveCount(4);
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("timeline-source-icons.png");
});

test("hides legacy activity once while keeping saved day filters", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  const events = [
    ...timelineSourceIconEvents,
    searchEvent(2201, "spotify-friends", "listen:track:friend", `${TEST_DATE}T10:30:00Z`, "Old track", ""),
    searchEvent(2202, "steam-friends", "steam:session:friend", `${TEST_DATE}T10:45:00Z`, "Old game", ""),
    searchEvent(2203, "google-location-sharing", "location:shared", `${TEST_DATE}T11:00:00Z`, "Old location", ""),
  ];
  await mockTimelineDay(page, events);
  await page.addInitScript(() => {
    if (localStorage.getItem("timeline:hiddenSources") !== null) return;
    localStorage.setItem("timeline:hiddenSources", '["youtube"]');
    localStorage.setItem("timeline:hiddenSources:defaultsApplied", "1");
  });
  await page.goto(`/?date=${TEST_DATE}`);
  await expect(page.getByText("Night Drive", { exact: true })).toBeVisible();
  await expect(page.locator(".timeline-section-content .source-icon svg")).toHaveCount(3);
  await page.getByRole("button", { name: "Filter sources, 4 hidden" }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: /YouTube/ })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemcheckbox", { name: /Spotify Friends/ }).click();
  await expect(page.getByText("Old track", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Old track", { exact: true })).toBeVisible();
  await expect(page.locator(".timeline-section-content .source-icon svg")).toHaveCount(4);
  await expectAppReady(page, unexpectedRequests);
});

test("renders the day vitals strip", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  // Registered after mockApi so it wins the route match for the health payload.
  await page.route(
    (url) => url.pathname === `/api/day/${TEST_DATE}/health`,
    async (route) => {
      await route.fulfill({
        json: {
          date: TEST_DATE,
          hasData: true,
          activity: { steps: 9_500, caloriesOut: 2_450, activeMinutes: 42, floors: 12 },
          sleep: {
            duration: 27_000_000,
            efficiency: 92,
            deepMinutes: 85,
            lightMinutes: 230,
            remMinutes: 95,
            score: {
              score: 82,
              breakdown: { duration: 90, deepSleep: 80, remSleep: 85, continuity: 88, onsetLatency: 75 },
              hasStageData: true,
            },
          },
          healthMetrics: {
            restingHR: { value: 61, status: "in_range", personalRange: [56, 64] },
            hrv: { value: 45, status: "in_range", personalRange: [28, 52] },
            spo2: { value: 93.6, status: "below", personalRange: [94.5, 97.5] },
            breathingRate: { value: 16.2, status: "in_range", personalRange: [15, 18] },
            skinTempVariation: { value: 0.2, status: "in_range", personalRange: [-1, 1] },
          },
          outOfRangeCount: 1,
          totalMetricCount: 5,
        },
      });
    },
  );
  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto(`/?date=${TEST_DATE}`);

  await expect(page.getByText("Vitals", { exact: true })).toBeVisible();
  await expect(page.getByText("9,500")).toBeVisible();
  await expect(page.getByText("steps", { exact: true })).toBeVisible();
  await expect(page.getByText("2,450")).toBeVisible();
  await expect(page.getByText("active · 12 floors")).toBeVisible();
  await expect(page.getByTitle("Sleep score").getByText("82")).toBeVisible();
  await expect(page.getByText("7h 30m sleep · 92% eff")).toBeVisible();
  await expect(page.getByText("93.6%")).toBeVisible();
  await expect(page.getByText("SpO2 · 95–98")).toBeVisible();
  await expect(page.getByText("4 in range")).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("day-vitals.png");
});

test("adapts Timeline navigation and date controls for a compact window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const unexpectedRequests = await openApp(page, `/?date=${TEST_DATE}`);

  const compactNavigation = page.getByRole("navigation", { name: "Primary" });
  const moreButton = compactNavigation.getByRole("button", { name: "More destinations" });
  await expect(compactNavigation).toBeVisible();
  await expectNavigationLinks(compactNavigation, MOBILE_NAV_ITEMS);
  await expect(moreButton).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Date navigation" })).toBeHidden();
  await expect(page.getByRole("heading", { name: "Wednesday, 15 January 2025", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose date, currently Wednesday, 15 January 2025" })).toBeVisible();
  await expect(page.getByText("No events for this day")).toBeVisible();

  const addEventButton = page.getByRole("button", { name: "Add event" });
  await addEventButton.click();
  const addEventMenu = page.getByRole("menu");
  await expect(addEventMenu).toBeVisible();
  const menuBounds = await addEventMenu.boundingBox();
  expect(menuBounds).not.toBeNull();
  if (!menuBounds) throw new Error("Add-event menu has no bounding box");
  expect(menuBounds.x).toBeGreaterThanOrEqual(0);
  expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(390);
  await addEventButton.click();
  await expect(addEventMenu).toBeHidden();

  await expect(page).toHaveScreenshot("app-compact.png");

  await moreButton.click();
  const moreDialog = page.getByRole("dialog", { name: "More destinations" });
  await expect(moreDialog).toBeVisible();
  await expect(moreDialog.getByRole("link", { name: "Search" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(moreDialog).toBeHidden();
  await expect(moreButton).toBeFocused();

  const hasRootOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(hasRootOverflow).toBe(false);

  await page.setViewportSize({ width: 700, height: 844 });
  await expect(page.getByRole("complementary", { name: "App navigation" })).toBeVisible();
  await expect(page.locator(".mobile-navigation-bar")).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Date navigation" })).toBeHidden();

  await page.setViewportSize({ width: 1024, height: 844 });
  await expect(page.getByRole("complementary", { name: "Date navigation" })).toBeVisible();
  expect(unexpectedRequests).toEqual([]);
});

for (const [width, panes, dayWidth] of [[1152, "&journal=true&summary=true", 300], [320, "", 320]] as const) {
  test(`Jellyfin thumbnails leave room for time ranges and expanded titles in a ${dayWidth}px day`, async ({ page }) => {
    const unexpected = await mockApi(page);
    const play = (id: number, name: string, start: string, end: string) => ({
      ...searchEvent(id, "jellyfin", "jellyfin:episode", `${TEST_DATE}T${start}:00Z`, name, ""),
      end_timestamp: `${TEST_DATE}T${end}:00Z`,
      jellyfin_artwork: true,
      raw_data: JSON.stringify({ start: { ItemId: String(id).repeat(32) } }),
    });
    const events = [
      play(1, "The Moonlit Parcel", "13:10", "13:52"),
      play(2, "The Last Ferry", "19:30", "19:50"),
      play(3, "The Lookout", "19:55", "20:25"),
    ];
    await page.route("**/api/summary/models", route => route.fulfill({ json: { models: [] } }));
    await page.route(url => url.pathname === "/api/day", route => route.fulfill({ json: { ...apiResponses["/api/day"], events } }));
    await page.route("**/api/events/*/jellyfin-artwork", route => route.fulfill({
      contentType: "image/svg+xml", body: attachmentMedia["/api/media/playwright/evening-train.svg"],
    }));

    const day = page.locator(".day-page-day");
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/?date=${TEST_DATE}${panes}`);
    await day.getByText("2 plays").click();
    await expect(day.getByText("13:10 – 13:52")).toBeVisible();
    await expect(day.locator("img")).toHaveCount(3);
    await day.evaluate(async el => {
      await document.fonts.ready;
      await Promise.all([...el.querySelectorAll("img")].map(image => image.decode()));
    });
    expect((await day.boundingBox())?.width).toBe(dayWidth);
    for (const event of events) {
      if (!event.title) throw new Error("Expected a play title");
      const title = day.getByText(event.title, { exact: true });
      expect((await title.boundingBox())?.width).toBeGreaterThan(100);
      expect(await day.locator(`#event-${event.id}`).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    expect(unexpected).toEqual([]);
  });
}

test("keeps the day's width and the clicked row's place as panes open beside it", async ({ page }) => {
  const rooms = Array.from({ length: 24 }, (_, hour) =>
    conversationEvent(2000 + hour, `${TEST_DATE}T${String(hour).padStart(2, "0")}:10:00.000Z`, "alice", "See you there.", {
      conversation_id: `room-${hour}`,
      title: `Room ${hour}`,
    }),
  );
  const unexpectedRequests = await mockApi(page);
  await page.route(
    (url) => url.pathname === "/api/day",
    (route) =>
      route.fulfill({
        json: {
          date: TEST_DATE,
          centerTimestamp: `${TEST_DATE}T12:00:00.000Z`,
          events: rooms,
          attachments: {},
          summary: {
            totalEvents: rooms.length,
            bySource: [{ source: "discord", count: rooms.length }],
            byType: [{ type: "message:group", count: rooms.length }],
            timeRange: { earliest: rooms[0].timestamp, latest: rooms[rooms.length - 1].timestamp },
          },
        },
      }),
  );
  // What an opened pane loads around the clicked message; its content is not under test here.
  await page.route(
    (url) => url.pathname === "/api/conversation/around",
    (route) =>
      route.fulfill({
        json: { title: "Room", events: [], hasBefore: false, hasAfter: false, beforeCursor: null, afterCursor: null, server: null },
      }),
  );
  await page.route(
    (url) => url.pathname === "/api/identities/resolve",
    (route) => route.fulfill({ json: { resolved: {} } }),
  );
  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto(`/?date=${TEST_DATE}`);

  const day = page.locator(".day-page-day");
  const dateNavigation = page.getByRole("complementary", { name: "Date navigation" });
  const closePane = page.getByTitle("Close pane");
  const width = async () => (await day.boundingBox())?.width;
  const top = async (row: Locator) => (await row.boundingBox())?.y;
  const room = (hour: number) => page.getByRole("button", { name: new RegExp(`Room ${hour}\\b`) });

  await expect(room(14)).toBeVisible();
  await room(14).evaluate((element) => element.scrollIntoView({ block: "center" }));
  expect(await width()).toBe(800);
  await expect(dateNavigation).toBeVisible();

  // One conversation fits beside the day: the day keeps its width, in every frame while the sidebar
  // gives way, and stays where it was.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const before = await top(room(14));
  await day.evaluate((element) => {
    const probe = { widths: new Set<number>(), running: true };
    (window as unknown as { dayProbe: typeof probe }).dayProbe = probe;
    const sample = () => {
      probe.widths.add(element.getBoundingClientRect().width);
      if (probe.running) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await room(14).click();
  await expect(closePane).toHaveCount(1);
  const widths = await page.evaluate(async () => {
    await Promise.all(document.getAnimations().map((animation) => animation.finished));
    const probe = (window as unknown as { dayProbe: { widths: Set<number>; running: boolean } }).dayProbe;
    probe.running = false;
    return [...probe.widths];
  });
  expect(widths).toEqual([800]);
  await expect(dateNavigation).toBeHidden();
  expect(await top(room(14))).toBe(before);
  await page.emulateMedia({ reducedMotion: "reduce" });

  // A second does not fit, so the day narrows, and the row just opened from the keyboard stays put.
  const second = await top(room(15));
  await room(15).focus();
  await page.keyboard.press("Enter");
  await expect(closePane).toHaveCount(2);
  expect(await width()).toBeLessThan(800);
  expect(await top(room(15))).toBeCloseTo(second ?? Number.NaN, 0);

  // The day still changes from the keyboard with the sidebar away.
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("heading", { name: "Tuesday, 14 January 2025", level: 1 })).toBeVisible();

  await closePane.first().click();
  await closePane.first().click();
  await expect(dateNavigation).toBeVisible();
  expect(await width()).toBe(800);
  expect(unexpectedRequests).toEqual([]);
});

test("keeps the selected activity ring inside its scroll viewport", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/?date=2025-01-14");
  const selectedDate = page.locator('button[data-date="2025-01-14"]');

  await expect(selectedDate).toBeVisible();
  await expect(selectedDate).toHaveCSS("box-shadow", /inset/);
  await expectAppReady(page, unexpectedRequests);
});

test("renders search results", async ({ page }) => {
  const timing = page.waitForRequest("**/api/page-timing");
  const unexpectedRequests = await openApp(page, "/search?q=library");
  const sample = await timing;
  expect(sample.postDataJSON()).toEqual({ route: "/search", durationMs: expect.any(Number) });
  expect(sample.headers()).not.toHaveProperty("referer");

  await expect(page).toHaveTitle("Search · Timeline");
  await expect(page.getByRole("combobox", { name: "Search timeline" })).toHaveValue("library");
  await expect(page.getByText("3 events loaded")).toBeVisible();
  await expect(page.getByText("Library study session")).toBeVisible();
  await expect(page.getByText("Library reading list")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Utilities" }).getByRole("link", { name: "Search", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("search.png");
});

test("expands Discord search context on demand and links to a delayed reply", async ({ page }) => {
  const unexpected = await mockApi(page);
  let loads = 0;
  await page.route("**/api/search?*", route => route.fulfill({ json: {
    events: [conversationEvents[0], searchEvents[0]], count: 2, nextCursor: null,
  } }));
  await page.route("**/api/identities/resolve", route => route.fulfill({ json: { resolved: apiResponses["/api/conversation"].participants } }));
  await page.route("**/api/discord/search-context/1001?*", route => {
    loads++;
    return route.fulfill({ json: { messages: [
      { id: 1002, timestamp: "2025-01-15T09:01:00Z", relation: "nearby", author: "Alice", content: "I can bring the notes from last week." },
      { id: 1003, timestamp: "2025-01-15T09:02:00Z", relation: "nearby", author: "Bob", content: "The slides are in the shared folder." },
      { id: 1004, timestamp: "2025-01-15T09:42:00Z", relation: "reply", author: "Bob", content: "Yes, the quiet room is booked for ten." },
    ] } });
  });
  await page.goto("/search?q=library");
  const toggle = page.getByRole("button", { name: "Show context" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expectAppReady(page, unexpected);
  expect(loads).toBe(0);
  await toggle.click();
  const reply = page.getByRole("link", { name: /quiet room is booked/ });
  await expect(reply).toHaveAttribute("href", "/conversation/discord/study-group#event-1004");
  await expect(page.getByText("Direct reply")).toBeVisible();
  await expect(page.getByText("Nearby")).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(reply).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Hide context" }).click();
  await expect(reply).toHaveCount(0);
  expect(loads).toBe(1);
  expect(unexpected).toEqual([]);
});

test("renders indexing", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/settings/indexing");
  await expect(page.getByRole("heading", { name: "Indexing" })).toBeVisible();
  await expect(page.getByText("42 missing files")).toBeVisible();
  await expect(page.getByText("731 described")).toBeVisible();
  await expectAppReady(page, unexpectedRequests);
  await expect(page).toHaveScreenshot("indexing.png");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByText("How messages are grouped").click();
  await expect(page.getByRole("link", { name: "Open Evaluations" })).toHaveAttribute("href", "/eval");
  await page.getByText("Attachment storage").click();
  await expect(page.getByText("1,284")).toBeVisible();
  await page.getByText("History and estimated time").click();
  await page
    .getByRole("radiogroup", { name: "History range" })
    .getByText("All", { exact: true })
    .click();
  await expect(page.getByRole("img", { name: /Attachment description backlog by day/ })).toBeVisible();
  await expect(page.getByText("87%", { exact: true })).toBeVisible();
  await expect(page.getByText(/\+4 pts since/)).toBeVisible();
  const content = page.getByRole("heading", { name: "Indexing" }).locator("../..");
  expect(await content.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(unexpectedRequests).toEqual([]);
});

test("renders attachments", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/attachments");

  await expect(page).toHaveTitle("Attachments · Timeline");
  await expect(page.getByRole("heading", { name: "Attachments", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Indexing" })).toHaveAttribute("href", "/settings/indexing");
  const sourceFilter = page.getByRole("button", { name: "Filter sources, 4 hidden" });
  await sourceFilter.click();
  await expect(page.getByRole("menuitemcheckbox", { name: /Discord/ })).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await expect(page.getByRole("menuitemcheckbox", { name: /Recall/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await sourceFilter.click();
  await expect(page.getByRole("heading", { name: "January 2025", level: 2 })).toBeVisible();
  await expect(page.getByTitle("A winding coastal path beside blue water")).toBeVisible();
  await expect(page.getByRole("button", { name: "More utilities" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect
    .poll(() =>
      page.locator("img[alt]").evaluateAll((images) =>
        images.slice(0, 6).every((image) => (image as HTMLImageElement).complete),
      ),
    )
    .toBe(true);
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("attachments.png");
});

test("renders the sync overview", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/sync");

  await expect(page).toHaveTitle("Sync · Timeline");
  await expect(page.getByRole("heading", { name: "Sync", level: 2 })).toBeVisible();
  await expect(page.getByRole("link", { name: "View Discord sync details" })).toBeVisible();
  await expect(page.getByText("Packaged build")).toHaveCount(0);
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("sync-overview.png");
  await page.getByRole("button", { name: "Activity" }).click();
  await expect(page.getByText("Recent Activity")).toBeVisible();
  await page.getByRole("button", { name: "Service", exact: true }).click();
  await expect(page.getByText("Uptime")).toBeVisible();
  await page.goBack();
  await expect(page.getByText("Recent Activity")).toBeVisible();
});

test("renders sync action states", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  const unexpectedRequests = await mockApi(page);
  const baseStatus = apiResponses["/api/status"];
  const baseSource = baseStatus.scheduler.sources[0];
  const sources = [
    { ...baseSource, source: "discord", description: "Import chat history" },
    {
      ...baseSource,
      source: "spotify",
      description: "Import listening history",
      isRunning: true,
      lastRun: {
        ...baseSource.lastRun,
        time: "2025-01-15T11:59:00.000Z",
        isRunning: true,
        eventsAdded: 0,
        eventsUpdated: 0,
      },
      nextRunAt: "2025-01-15T13:00:00.000Z",
    },
    {
      ...baseSource,
      source: "github",
      description: "Import development activity",
      enabled: false,
      nextRunAt: null,
    },
    {
      ...baseSource,
      source: "backup-offsite",
      description: "Archive the timeline database",
      intervalMs: 21_600_000,
      nextRunAt: "2025-01-15T17:00:00.000Z",
    },
  ];
  const queuedJob = {
    id: 42,
    kind: "sync",
    source: "discord",
    payload: {},
    dedupeKey: "sync:discord",
    status: "queued",
    priority: 0,
    attempt: 0,
    maxAttempts: 3,
    enqueuedAt: "2025-01-15 11:58:00",
    notBefore: "2025-01-15 11:58:00",
    startedAt: null,
    finishedAt: null,
    workerId: null,
    workerLeaseUntil: null,
    result: null,
    error: null,
    trigger: "scheduler",
  };
  const runningJob = {
    ...queuedJob,
    id: 43,
    source: "spotify",
    dedupeKey: "sync:spotify",
    status: "running",
    priority: 10,
    startedAt: "2025-01-15 11:59:00",
    workerId: "worker-1",
    trigger: "manual",
  };

  await page.route(
    (url) => url.pathname === "/api/status",
    async (route) => {
      await route.fulfill({
        json: {
          ...baseStatus,
          scheduler: { ...baseStatus.scheduler, sources },
          queue: [queuedJob, runningJob],
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/sync/sources",
    async (route) => {
      await route.fulfill({
        json: {
          sources: sources.map((source) => ({
            name: source.source,
            description: source.description,
            configured: true,
            enabled: source.enabled,
            interval: null,
            effectiveInterval: "1h",
            effectiveIntervalMs: source.intervalMs,
            defaultInterval: "1h",
            settings: {},
            settingsSchema: [],
            secrets: [],
          })),
        },
      });
    },
  );

  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto("/sync");

  await expect(page.getByRole("button", { name: "Queued" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Running…" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Disabled" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled();
  await expectAppReady(page, unexpectedRequests);

  const syncSourcesSection = page.getByRole("list", { name: "Sources", exact: true });
  await expect(syncSourcesSection).toHaveScreenshot("sync-action-states.png");
});

test("renders settings", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/settings");

  await expect(page).toHaveTitle("Settings · Timeline");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Version & build", level: 2 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByText("Packaged build")).toBeVisible();
  await expect(page.getByText("0.8.1")).toBeVisible();
  await expect(page.getByText("Package the Timeline service")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Updates & changes" })).toBeVisible();
  await expect(page.getByText("An update is available.")).toBeVisible();
  await expect(page.getByText("Faster timeline searches.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Download for macOS" })).toHaveAttribute(
    "href", apiResponses["/api/releases/latest"].latest.downloadUrl,
  );
  await expect(page.getByRole("heading", { name: "Network", level: 2 })).toBeVisible();
  await expect(page.getByLabel("Blocked Wi-Fi networks")).toHaveValue("iPhone\nTrain WiFi");
  await expect(page.getByRole("link", { name: /^Indexing/ })).toHaveAttribute("href", "/settings/indexing");
  await expect(page.getByRole("link", { name: /^Backups/ })).toHaveAttribute("href", "/settings/backups");
  await expect(page.getByRole("link", { name: /^T3 Code/ })).toHaveAttribute("href", "/settings/integrations/t3");
  await expect(page.getByRole("heading", { name: "Transcription", level: 2 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Set key" })).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("settings.png");
});

test("opens Settings before its cards load and keeps edits while credits load", async ({ page }) => {
  const unexpectedRequests = await openApp(page, `/?date=${TEST_DATE}`);
  await expect(page.getByText("No events for this day")).toBeVisible();
  const local = Promise.withResolvers<void>();
  const remote = Promise.withResolvers<void>();
  for (const [path, gate] of [
    ["/api/status", local],
    ["/api/settings/network", local],
    ["/api/transcription/status", remote],
    ["/api/releases/latest", remote],
  ] as const) {
    await page.route((url) => url.pathname === path, async (route) => {
      await gate.promise;
      await route.fallback();
    });
  }

  const networks = page.getByLabel("Blocked Wi-Fi networks");
  try {
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("link", { name: /^Indexing/ })).toHaveAttribute("href", "/settings/indexing");
  await expect(page.getByRole("link", { name: /^Backups/ })).toBeVisible();
    await expect(networks).toBeDisabled();
    await expect(networks).toHaveAttribute("placeholder", "Loading…");
    local.resolve();
    await expect(networks).toHaveValue(apiResponses["/api/settings/network"].blockedNetworks.join("\n"));
    await networks.fill("Hotspot");
    await expect(page.getByText("Checking releases…")).toBeVisible();
  } finally {
    local.resolve();
    remote.resolve();
  }
  await expect(page.getByRole("button", { name: "Set key" })).toBeVisible();
  await expect(page.getByText("An update is available.")).toBeVisible();
  await expect(networks).toHaveValue("Hotspot");
  expect(unexpectedRequests).toEqual([]);
});

test("reports unavailable service status in Settings and Sync", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  await page.addInitScript(() => {
    const timestamp = Date.now();
    const queries = ["serviceStatus", "syncSources"].map(key => ({
      queryKey: [key],
      queryHash: JSON.stringify([key]),
      state: { data: { error: "Unavailable" }, dataUpdatedAt: timestamp, status: "success", fetchStatus: "idle" },
    }));
    localStorage.setItem("timeline-query-cache", JSON.stringify({ buster: "v4", timestamp, clientState: { queries, mutations: [] } }));
  });
  await page.route("**/api/status", (route) =>
    route.fulfill({ status: 503, json: { error: "Service unavailable" } }),
  );
  await page.goto("/settings");
  await expect(page.getByText("Failed to load version information.")).toBeVisible();
  await expect(page.getByLabel("Blocked Wi-Fi networks")).toBeEnabled();
  await page.goto("/sync");
  await expect(page.getByText("Failed to load service status.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Import phone-sms" })).toBeVisible();
  await expect(page.getByText("No imports yet", { exact: true })).toHaveCount(0);
  await page.getByLabel("Find a source").fill("Discord");
  await expect(page.getByText("No matching sources.")).toHaveCount(0);
  await page.goto("/sync/discord");
  await expect(page.getByText("Status unavailable")).toBeVisible();
  await expect(page.getByText("Run history")).toBeVisible();

  await page.unroute("**/api/status");
  await page.goto("/settings");
  await expect(page.getByText("Packaged build")).toBeVisible();
  expect(unexpectedRequests).toEqual([]);
});

test("reports JSON errors for sync sources and run history", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  await page.route("**/api/sync/sources", route =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }),
  );
  await page.goto("/sync/discord");
  await expect(page.getByText("Failed to load sync source details.")).toBeVisible();
  await page.unroute("**/api/sync/sources");
  await page.route(url => url.pathname === "/api/status/sync-history", route =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }),
  );
  await page.reload();
  await expect(page.getByText("Failed to load run history.")).toBeVisible();
  expect(unexpectedRequests).toEqual([]);
});

test("reports a failed release check and retries from Settings", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  let checks = 0;
  await page.route((url) => url.pathname === "/api/releases/latest", async (route) => {
    checks++;
    if (checks === 1) {
      await route.fulfill({ status: 503, json: { error: "GitHub denied release access." } });
    } else {
      await route.fulfill({ json: apiResponses["/api/releases/latest"] });
    }
  });
  await page.goto("/settings");
  await expect(page.getByText("Could not check releases.")).toBeVisible();
  await expect(page.getByText("GitHub denied release access.")).toBeVisible();
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(page.getByText("An update is available.")).toBeVisible();
  expect(checks).toBe(2);
  expect(unexpectedRequests).toEqual([]);
});

test("keeps packaged build identity inside a compact Settings window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const unexpectedRequests = await openApp(page, "/settings");

  await expect(page.getByText("Packaged build")).toBeVisible();
  await expect(page.getByText("0.8.1")).toBeVisible();
  await expect(page.getByText("Package the Timeline service")).toBeVisible();
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  expect(unexpectedRequests).toEqual([]);

  const hasRootOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(hasRootOverflow).toBe(false);
});

test("renders a sync source", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/sync/discord");

  await expect(page).toHaveTitle("Sync · Timeline");
  await expect(page.getByRole("heading", { name: "Discord", level: 1 })).toBeVisible();
  await expect(page.getByText("Import Discord messages and reactions")).toBeVisible();
  await expect(page.getByText("Run history")).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("sync-discord.png");

  const sections = page.getByRole("navigation", { name: "Source sections" });
  await page.route("**/api/sync/sources/discord/reaction-backfill", async route => {
    expect(route.request().postDataJSON()).toEqual({ action: "status" });
    await route.fulfill({ json: { bot: "store", run: {
      id: "trial", state: "running", guild: "22", channel: "33", before: "2025-01-01",
      stats: { channels: 1, messages: 4, candidates: 4, saved: 1, changed: 1, denied: 0, invalid: 0, unavailable: 0, raced: 0 },
    } } });
  });
  await sections.getByRole("button", { name: "Maintenance" }).click();
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(page).toHaveURL(/tab=maintenance$/);
  await sections.getByRole("button", { name: "Settings" }).click();
  await expect(sections.getByText("50%")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sync Now" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await expectAppReady(page, unexpectedRequests);
});

test("returns Google Health sign-in to Settings and only shows the outcome once", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  const health = {
    ...apiResponses["/api/sync/sources"].sources[0],
    name: "google-health",
    description: "Import workouts",
    authStatus: "connected",
    connection: { newPermissions: false, workoutRoutes: true, webConnected: true },
  };
  await page.route("**/api/sync/sources", route => route.fulfill({ json: { sources: [health] } }));
  await page.goto("/sync/google-health?tab=settings&connection=connected");
  const outcome = page.getByText(/Google Health connected/);
  await expect(outcome).toBeVisible();
  await expect(page).toHaveURL(/\/sync\/google-health\?tab=settings$/);
  const sections = page.getByRole("navigation", { name: "Source sections" });
  await expect(sections.getByText("Maintenance")).toHaveCount(0);
  await sections.getByText("Overview").click();
  await expect(page).toHaveURL(/\/sync\/google-health$/);
  await sections.getByText("Settings").click();
  await expect(page.getByRole("button", { name: "Reconnect" })).toBeVisible();
  await expect(outcome).toHaveCount(0);
  await expectAppReady(page, unexpectedRequests);
});

test("hands a queued sync job off to persisted run history", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  let jobCompleted = false;
  const job = {
    id: 42,
    kind: "sync",
    source: "discord",
    payload: {},
    dedupeKey: "sync:discord",
    status: "queued",
    priority: 10,
    attempt: 0,
    maxAttempts: 1,
    enqueuedAt: "2025-01-15 12:00:00",
    notBefore: "2025-01-15 12:00:00",
    startedAt: null,
    finishedAt: null,
    workerId: null,
    workerLeaseUntil: null,
    result: null,
    error: null,
    trigger: "manual",
  };
  const baseStatus = apiResponses["/api/status"] as Record<string, unknown>;

  await page.route(
    (url) => url.pathname === "/api/status/trigger-sync",
    async (route) => {
      await route.fulfill({
        json: { success: true, jobId: job.id, deduped: false, message: `Sync queued (job #${job.id})` },
      });
    },
  );
  await page.route(
    (url) => url.pathname === `/api/jobs/${job.id}`,
    async (route) => {
      await route.fulfill({
        json: {
          job: jobCompleted
            ? {
                ...job,
                status: "succeeded",
                startedAt: "2025-01-15 12:00:01",
                finishedAt: "2025-01-15 12:00:04",
                result: { success: true, eventsAdded: 2, eventsUpdated: 0 },
              }
            : job,
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/status",
    async (route) => {
      await route.fulfill({ json: { ...baseStatus, queue: jobCompleted ? [] : [job] } });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/status/sync-history",
    async (route) => {
      const entries = jobCompleted
        ? [{
            ...syncHistoryEntry,
            id: 2,
            job_id: job.id,
            started_at: "2025-01-15 12:00:01",
            finished_at: "2025-01-15 12:00:04",
            events_added: 2,
            events_updated: 0,
            duration_ms: 3_000,
            metadata: null,
          }]
        : [];
      await route.fulfill({ json: { entries, count: entries.length } });
    },
  );

  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto("/sync/discord");
  await expectAppReady(page, unexpectedRequests);

  await page.getByRole("button", { name: "Sync Now" }).click();
  const runRows = page.locator("tbody tr");
  await expect(runRows).toHaveCount(1);
  await expect(runRows.first()).toContainText("Queued");
  await expect(runRows.first()).toContainText("#42");

  jobCompleted = true;
  await expect(runRows).toHaveCount(1);
  await expect(runRows.first()).toContainText("OK");
  await expect(runRows.first()).toContainText("+2");
  await expect(runRows.first()).not.toContainText("#42");
  expect(unexpectedRequests).toEqual([]);
});

const backupSyncSource: SyncSourceInfo = {
  name: "backup",
  description: "Backup timeline database to NAS",
  configured: true,
  enabled: true,
  interval: null,
  effectiveInterval: "30m",
  effectiveIntervalMs: 1_800_000,
  defaultInterval: "30m",
  settings: { destination: "/mnt/backups", keep_count: 24, compress: true, mode: "full" },
  secrets: [],
  settingsSchema: [
    {
      key: "destination",
      type: "string",
      label: "Backup directory",
      description: "Directory backups are written to",
      required: true,
    },
    {
      key: "keep_count",
      type: "number",
      label: "Backups to retain",
      description: "Number of completed backups to keep",
      integer: true,
      min: 1,
      default: 24,
    },
    {
      key: "compress",
      type: "boolean",
      label: "Compress backups",
      description: "Gzip each backup after writing",
      default: true,
    },
    {
      key: "mode",
      type: "select",
      label: "Backup mode",
      description: "Full copy or incremental",
      options: ["full", "incremental"],
      default: "full",
    },
  ],
};

const backupOffsiteSyncSource = {
  name: "backup-offsite",
  description: "Encrypt and back up app-state.db offsite to R2",
  configured: true,
  enabled: true,
  interval: "6h",
  effectiveInterval: "6h",
  effectiveIntervalMs: 21_600_000,
  defaultInterval: "6h",
  settings: {
    keep_count: 14,
    blocked_ssids: ["Example Phone", "Train WiFi"],
    require_unmetered: true,
    on_unknown: "skip",
  },
  secrets: [],
  settingsSchema: [
    {
      key: "keep_count",
      type: "number",
      label: "Offsite backups to retain",
      description: "Number of uploaded snapshots to keep",
      integer: true,
      min: 1,
      default: 28,
    },
    {
      key: "blocked_ssids",
      type: "string-list",
      label: "Blocked Wi-Fi networks",
      description: "Skip when the active Wi-Fi network name contains one of these values",
      default: [],
    },
    {
      key: "require_unmetered",
      type: "boolean",
      label: "Require unmetered network",
      description: "Skip on expensive or constrained network connections",
      default: false,
    },
    {
      key: "on_unknown",
      type: "select",
      label: "When network status is unknown",
      description: "Choose whether to run when network checks cannot be determined",
      options: ["proceed", "skip"],
      default: "proceed",
    },
  ],
} satisfies SyncSourceInfo;

test("renders a schema-driven sync source", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  const configurationPatches: unknown[] = [];
  let currentBackup: SyncSourceInfo = structuredClone(backupSyncSource);
  // Scope the schema'd source to this test so the /sync overview baseline stays
  // discord-only. Registered after mockApi so it wins the route match.
  const baseSources = (apiResponses["/api/sync/sources"] as { sources: unknown[] }).sources;
  await page.route(
    (url) => url.pathname === "/api/sync/sources",
    async (route) => {
      await route.fulfill({ json: { sources: [...baseSources, currentBackup] } });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/sync/sources/backup",
    async (route) => {
      const patch = route.request().postDataJSON() as {
        enabled?: boolean;
        interval?: string | null;
        settings?: Record<string, unknown>;
      };
      configurationPatches.push(patch);
      const settings = { ...currentBackup.settings };
      for (const [key, value] of Object.entries(patch.settings ?? {})) {
        if (value === null) delete settings[key];
        else settings[key] = value;
      }
      currentBackup = {
        ...currentBackup,
        enabled: patch.enabled ?? currentBackup.enabled,
        interval: patch.interval === undefined ? currentBackup.interval : patch.interval,
        settings,
      };
      await route.fulfill({ json: currentBackup });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/status/sync-history",
    async (route) => {
      await route.fulfill({ json: { entries: [], count: 0 } });
    },
  );
  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto("/sync/backup");
  await page.getByRole("navigation", { name: "Source sections" }).getByRole("button", { name: "Settings" }).click();

  await expect(page).toHaveTitle("Sync · Timeline");
  await expect(page.getByRole("heading", { name: "Backup", level: 1 })).toBeVisible();
  await expect(page.getByText("Backup directory")).toBeVisible();
  await expect(page.getByText("Backups to retain")).toBeVisible();
  await expect(page.getByText("Compress backups")).toBeVisible();
  await expect(page.getByText("Backup mode")).toBeVisible();
  await expect(page.getByLabel("Backup directory", { exact: true })).toHaveValue("/mnt/backups");
  await expect(page.getByRole("radio", { name: "full" })).toBeChecked();
  await expectAppReady(page, unexpectedRequests);

  const saveChanges = page.getByRole("button", { name: "Save changes" });
  const discardChanges = page.getByRole("button", { name: "Discard changes" });
  await expect(saveChanges).toBeDisabled();
  await expect(discardChanges).toBeDisabled();
  await expectDisabledHoverStylesStable(saveChanges);
  await expectDisabledHoverStylesStable(discardChanges);
  await page.getByRole("switch", { name: "Automatic sync" }).click();
  await page.getByLabel("Sync interval").fill("45m");
  await page.getByLabel("Backup directory", { exact: true }).fill("  /srv/timeline-backups  ");
  await page.getByLabel("Backups to retain", { exact: true }).fill("12");
  await page.getByRole("switch", { name: "Compress backups" }).click();
  await page.getByText("incremental", { exact: true }).click();

  expect(configurationPatches).toEqual([]);
  await expect(page.getByRole("status").filter({ hasText: "6 unsaved changes" })).toBeVisible();
  await expect(page).toHaveScreenshot("sync-backup.png");

  page.once("dialog", dialog => dialog.dismiss());
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect(page.getByLabel("Sync interval", { exact: true })).toHaveValue("45m");

  await saveChanges.click();
  await expect.poll(() => configurationPatches).toEqual([
    {
      enabled: false,
      interval: "45m",
      settings: {
        destination: "/srv/timeline-backups",
        keep_count: 12,
        compress: false,
        mode: "incremental",
      },
    },
  ]);
  await expect(saveChanges).toBeDisabled();
  await expect(page.getByRole("button", { name: "Sync Now" })).toBeDisabled();

  const useSourceDefaults = page.getByRole("button", { name: "Use source defaults" });
  await expect(useSourceDefaults).toBeEnabled();
  await useSourceDefaults.click();
  await expect(page.getByRole("switch", { name: "Automatic sync" })).not.toBeChecked();
  await expect(page.getByLabel("Sync interval")).toHaveValue("");
  await expect(page.getByLabel("Backup directory", { exact: true })).toHaveValue(
    "/srv/timeline-backups"
  );
  await expect(page.getByLabel("Backups to retain")).toHaveValue("24");
  await expect(page.getByRole("switch", { name: "Compress backups" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "full" })).toBeChecked();
  expect(configurationPatches).toHaveLength(1);

  await saveChanges.click();
  await expect.poll(() => configurationPatches).toEqual([
    {
      enabled: false,
      interval: "45m",
      settings: {
        destination: "/srv/timeline-backups",
        keep_count: 12,
        compress: false,
        mode: "incremental",
      },
    },
    {
      interval: null,
      settings: {
        keep_count: null,
        compress: null,
        mode: null,
      },
    },
  ]);
  await expect(useSourceDefaults).toBeDisabled();
});

test("renders the offsite backup configuration form", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  const baseSources = (apiResponses["/api/sync/sources"] as { sources: unknown[] }).sources;
  await page.route(
    (url) => url.pathname === "/api/sync/sources",
    async (route) => {
      await route.fulfill({ json: { sources: [...baseSources, backupOffsiteSyncSource] } });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/status/sync-history",
    async (route) => {
      await route.fulfill({ json: { entries: [], count: 0 } });
    },
  );
  await page.clock.setFixedTime(new Date("2025-01-15T12:00:00.000Z"));
  await page.goto("/sync/backup-offsite?tab=settings");

  await expect(page.getByRole("heading", { name: "Offsite Backup", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Offsite backups to retain", { exact: true })).toHaveValue("14");
  await expect(page.getByLabel("Blocked Wi-Fi networks", { exact: true })).toHaveValue(
    "Example Phone\nTrain WiFi",
  );
  await expect(page.getByRole("switch", { name: "Require unmetered network" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "skip" })).toBeChecked();
  await expectAppReady(page, unexpectedRequests);

  await expect(page.getByRole("form", { name: "Source configuration" })).toHaveScreenshot(
    "sync-backup-offsite.png",
  );
});

test("renders contacts", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/contacts");

  await expect(page).toHaveTitle("Contacts · Timeline");
  await expect(page.getByPlaceholder("Search contacts...")).toBeVisible();
  await expect(page.getByRole("button", { name: /Alice/ })).toBeVisible();
  await expect(page.getByText("You", { exact: true })).toBeVisible();
  await expect(page.getByText("Select a contact to view details")).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("contacts.png");
});

test("renders a contact detail", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/contacts?id=1");

  await expect(page).toHaveTitle("Alice · Contacts · Timeline");
  await expect(page.getByRole("heading", { name: "Alice", level: 1 })).toBeVisible();
  await expect(page.getByText("You", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Not me" })).toBeVisible();
  await expect(page.getByText("Met through the local book club.")).toBeVisible();
  await expect(page.getByText("alice@example.com")).toBeVisible();
  await expect(page.getByText("Enjoys science fiction novels.")).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("contact-detail.png");
});

test("switches to contacts while its list is still loading", async ({ page }) => {
  const unexpectedRequests = await openApp(page, `/?date=${TEST_DATE}`);
  await expect(page.getByText("No events for this day")).toBeVisible();
  const contactsResponse = Promise.withResolvers<void>();

  await page.route(
    (url) => url.pathname === "/api/contacts",
    async (route) => {
      await contactsResponse.promise;
      await route.fulfill({ json: apiResponses["/api/contacts"] });
    },
  );

  try {
    await page.getByRole("link", { name: "People", exact: true }).click();
    await expect(page).toHaveURL("/contacts");
    await expect(page.getByPlaceholder("Search contacts...")).toBeVisible();
    await expect(page.getByText("Loading contacts...")).toBeVisible();
  } finally {
    contactsResponse.resolve();
  }
  await expect(page.getByRole("button", { name: /Alice/ })).toBeVisible();
  expect(unexpectedRequests).toEqual([]);
});

test("switches to the timeline while its day is still loading", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/contacts");
  await expect(page.getByPlaceholder("Search contacts...")).toBeVisible();
  const dayResponse = Promise.withResolvers<void>();

  await page.route(
    (url) => url.pathname === "/api/day",
    async (route) => {
      await dayResponse.promise;
      await route.fulfill({ json: apiResponses["/api/day"] });
    },
  );

  try {
    await page.getByRole("link", { name: "Timeline", exact: true }).click();
    await expect(page).toHaveURL("/");
    await expect(
      page.getByRole("heading", { name: "Wednesday, 15 January 2025", level: 1 }),
    ).toBeVisible();
    await expect(page.getByText("Loading events...")).toBeVisible();
  } finally {
    dayResponse.resolve();
  }
  await expect(page.getByText("No events for this day")).toBeVisible();
  expect(unexpectedRequests).toEqual([]);
});

test("renders conversations", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/conversations");

  await expect(page).toHaveTitle("Conversations · Timeline");
  await expect(page.getByPlaceholder("Search conversations...")).toBeVisible();
  await expect(page.getByText("1 conversation", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /Study Group/ })).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("conversations.png");
});

test("renders conversation message states", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/conversation/discord/study-group");

  await expect(page).toHaveTitle("Study Group · Timeline");
  await expect(page.getByRole("button", { name: "Follow in T3 Code" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Study Group", level: 2 })).toBeVisible();
  await expect(page.locator("#event-1003").getByText("Yes — the quiet room is booked for ten.")).toBeVisible();
  await expect(page.getByText("Forwarded", { exact: true })).toBeVisible();
  await expect(page.getByText("Missed", { exact: false })).toBeVisible();
  await expect(page.getByText("deleted", { exact: true })).toBeVisible();
  await expect(page.getByText("(edited)")).toHaveAttribute(
    "title",
    "Edited · 1 earlier version captured",
  );
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("conversation-messages.png");
});

test("renders health", async ({ page }) => {
  const unexpectedRequests = await openApp(
    page,
    "/health?view=month&mode=calendar&anchor=2025-01-01",
    {
    fixedTime: false,
    },
  );

  await expect(page).toHaveTitle("Health · Timeline");
  await expect(page.getByRole("heading", { name: "Health Dashboard", level: 1 })).toBeVisible();
  await expect(page.getByText("January 2025", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reset to recent" })).toBeEnabled();
  await expect(page.getByText("Avg Sleep", { exact: true })).toBeVisible();
  await expect(page.getByText("Avg Resting HR", { exact: true })).toBeVisible();
  await expect(page.getByText("Total Steps", { exact: true })).toBeVisible();
  await expect(page.locator("canvas").first()).toBeVisible();
  await expectChartsReady(page);
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("health-overview.png");

  await page.getByRole("button", { name: "Weight", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Weight Trend", level: 3 })).toBeVisible();
  await expect(page.getByText("Latest Weight", { exact: true })).toBeVisible();
  await expect(page.getByText(/BMI/)).toHaveCount(0);
});

test("labels the year change on a rolling health chart", async ({ page }) => {
  const unexpectedRequests = await mockApi(page);
  // Registered after mockApi so it wins the route match for the rolling-year payload.
  await page.route(
    (url) => url.pathname === "/api/health/stats",
    async (route) => {
      await route.fulfill({ json: healthYearStats });
    },
  );
  await page.clock.setFixedTime(new Date("2026-08-12T12:00:00.000Z"));
  await page.goto(
    "/health?section=sleep&view=year&mode=recent&anchor=2026-08-12",
  );

  await expect(page).toHaveTitle("Health · Timeline");
  await expect(page.getByText("Sept 2025 - Aug 2026", { exact: true })).toBeVisible();
  const chart = page
    .getByRole("heading", { name: "Sleep Duration Over Time", level: 3 })
    .locator("..");
  await expect(chart.locator("canvas")).toBeVisible();
  await expectChartsReady(page);
  await expectAppReady(page, unexpectedRequests);

  await chart.scrollIntoViewIfNeeded();
  const chartBounds = await chart.boundingBox();
  if (!chartBounds) throw new Error("Health year chart has no visible bounds");
  const axisHeight = 64;
  await expect(page).toHaveScreenshot("health-year-axis.png", {
    clip: {
      x: chartBounds.x,
      y: chartBounds.y + chartBounds.height - axisHeight,
      width: chartBounds.width,
      height: axisHeight,
    },
  });
});

test("renders health in a compact window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const unexpectedRequests = await openApp(
    page,
    "/health?view=month&mode=calendar&anchor=2025-01-01",
    {
      fixedTime: false,
    },
  );

  const compactNavigation = page.getByRole("navigation", { name: "Primary" });
  await expect(compactNavigation.getByRole("link", { name: "Health" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    compactNavigation.getByRole("button", { name: "More destinations" }),
  ).toHaveAttribute("aria-pressed", "false");
  await expect(compactNavigation.getByRole("link", { name: "Search" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Health", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByText("Health Dashboard", { exact: true })).toBeHidden();
  await expect(page.getByRole("radio", { name: "Week" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Month" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Year" })).toBeVisible();
  await expectChartsReady(page);
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  expect(unexpectedRequests).toEqual([]);

  const hasRootOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(hasRootOverflow).toBe(false);
  await expect(page).toHaveScreenshot("health-compact.png");
});


async function installHealthChartProbe(page: Page) {
  await page.addInitScript(() => {
    type TextBox = { text: string; left: number; right: number; top: number; bottom: number };
    const boxes = new Map<HTMLCanvasElement, Map<string, TextBox>>();
    const measuredWidths = new WeakMap<Element, number>();
    Object.assign(window, { chartMeasuredWidths: measuredWidths });
    Object.assign(window, { chartViewportResized: false });
    window.addEventListener("resize", () => Object.assign(window, { chartViewportResized: true }));
    const NativeResizeObserver = window.ResizeObserver;
    window.ResizeObserver = class extends NativeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          for (const entry of entries) measuredWidths.set(entry.target, entry.target.clientWidth);
          callback(entries, observer);
        });
      }
    };
    const paintSizes = new Map<HTMLCanvasElement, Set<string>>();
    Object.defineProperty(window, "chartTextBoxes", { value: boxes });
    Object.defineProperty(window, "chartPaintSizes", { value: paintSizes });
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    const clearRect = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      boxes.delete(this.canvas);
      clearRect.apply(this, args);
    };
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      const sizes = paintSizes.get(this.canvas) ?? new Set<string>();
      sizes.add(`${this.canvas.width}x${this.canvas.height}`);
      paintSizes.set(this.canvas, sizes);
      const metrics = this.measureText(text);
      const transform = this.getTransform();
      const start = transform.transformPoint(new DOMPoint(x - metrics.actualBoundingBoxLeft, y - metrics.actualBoundingBoxAscent));
      const end = transform.transformPoint(new DOMPoint(x + metrics.actualBoundingBoxRight, y + metrics.actualBoundingBoxDescent));
      const entries = boxes.get(this.canvas) ?? new Map<string, TextBox>();
      entries.set(`${text}:${start.x}:${start.y}`, { text, left: start.x, right: end.x, top: start.y, bottom: end.y });
      boxes.set(this.canvas, entries);
      fillText.call(this, text, x, y, maxWidth);
    };
  });
}

for (const viewportWidth of [390, 1280, 2560]) {
  test(`keeps dense health dates readable at ${viewportWidth}px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: viewportWidth, height: 1000 });
    await installHealthChartProbe(page);
    const unexpectedRequests = await mockApi(page);
    await page.route((url) => url.pathname === "/api/health/stats", async (route) => {
      const view = new URL(route.request().url()).searchParams.get("view");
      const count = view === "week" ? 7 : view === "year" ? 12 : 30;
      const dates = Array.from({ length: count }, (_, i) => {
        const date = view === "year" ? new Date(Date.UTC(2025, 8 + i, 15)) : new Date(Date.UTC(2026, 7, 30 + i));
        return date.toISOString().slice(0, 10);
      });
      await route.fulfill({ json: {
        ...healthStats,
        sleep: { ...healthStats.sleep, byDay: dates.map((date, i) => ({
          ...healthStats.sleep.byDay[i % 3], date,
          startTime: `${date}T01:00:00.000Z`, endTime: `${date}T08:00:00.000Z`,
        })) },
        heart: { ...healthStats.heart, byDay: dates.map(date => ({ date, restingHR: 60 })) },
        hrv: { ...healthStats.hrv, byDay: dates.map(date => ({ date, rmssd: 40 })) },
        activity: { ...healthStats.activity, byDay: dates.map(date => ({ date, steps: 6000 })) },
        weight: { ...healthStats.weight, byDay: dates.map(date => ({ date, weight: 70 })) },
      } });
    });
    await page.clock.setSystemTime(new Date("2026-09-28T12:00:00Z"));
    await page.goto("/health?view=month");
    for (const view of ["Month", "Week", "Year"]) {
      await page.locator("label").filter({ hasText: new RegExp(`^${view}$`) }).click();
      for (const section of ["Overview", "Sleep", "Heart", "Activity", "Weight"]) {
        await page.getByRole("button", { name: section, exact: true }).click();
        await expect(page.locator("canvas").first()).toBeVisible();
        await expectChartsReady(page);
        const charts = page.getByRole("region", { name: "Date chart" });
        expect(await charts.count()).toBeGreaterThan(0);
        for (const chart of await charts.all()) {
          const result = await chart.evaluate((element) => {
            type Box = { text: string; left: number; right: number; top: number; bottom: number };
            const probe = window as unknown as {
              chartTextBoxes: Map<HTMLCanvasElement, Map<string, Box>>;
              chartPaintSizes: Map<HTMLCanvasElement, Set<string>>;
            };
            const canvas = element.querySelector("canvas");
            if (!canvas) throw new Error("Missing chart canvas");
            const boxes = [...(probe.chartTextBoxes.get(canvas)?.values() ?? [])];
            const overlaps: string[] = [];
            for (let i = 0; i < boxes.length; i++) {
              const a = boxes[i];
              for (const b of boxes.slice(i + 1)) {
                if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
                  overlaps.push(`${a.text} / ${b.text}`);
                }
              }
            }
            const month = boxes.find(box => box.text === "Aug");
            const firstDateX = month ? (month.left + month.right) / 2 : Infinity;
            return { dateRows: [...new Set(boxes.filter(box => /^\d{1,2}$/.test(box.text) && box.right >= firstDateX && box.top > canvas.height * 0.65).map(box => box.top))], paintSizes: [...(probe.chartPaintSizes.get(canvas) ?? [])], text: boxes.map(box => box.text), overlaps, clipped: boxes.filter(box => box.left < 0 || box.right > canvas.width || box.top < 0 || box.bottom > canvas.height) };
          });
          expect(result.text.length).toBeGreaterThan(5);
          expect(result.overlaps, `${view} ${section}`).toEqual([]);
          expect(result.clipped, `${view} ${section}`).toEqual([]);
          if (view === "Month" && section === "Overview") expect(result.paintSizes).toHaveLength(1);
          if (view === "Month") {
            expect(result.dateRows, `${section} day numbers must share one baseline`).toHaveLength(1);
            expect(result.text).toContain("30");
            expect(result.text).toContain("Aug");
            expect(result.text).toContain("Sept");
          }
          if (view === "Week") expect(result.text).toContain("Sun");
          if (view === "Year") expect(result.text).toContain("2026");
          expect(await chart.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(false);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
        if (viewportWidth === 390 && view === "Month" && section === "Activity") {
          const bounds = await charts.first().boundingBox();
          if (!bounds) throw new Error("Missing activity chart bounds");
          // August 31 is between the compact axis ticks, but its data remains selectable.
          const secondDayX = await charts.first().evaluate(element => {
            type Box = { text: string; left: number; right: number };
            const probe = window as unknown as { chartTextBoxes: Map<HTMLCanvasElement, Map<string, Box>> };
            const canvas = element.querySelector("canvas");
            if (!canvas) throw new Error("Missing chart canvas");
            const labels = [...(probe.chartTextBoxes.get(canvas)?.values() ?? [])];
            const first = labels.find(label => label.text === "30");
            const last = labels.find(label => label.text === "28");
            if (!first || !last) throw new Error("Missing date endpoints");
            const firstX = (first.left + first.right) / 2;
            const lastX = (last.left + last.right) / 2;
            return (firstX + (lastX - firstX) / 29) * canvas.clientWidth / canvas.width;
          });
          await page.mouse.click(bounds.x + secondDayX, bounds.y + bounds.height / 2);
          await expect(page.getByText("2026-08-31: 6,000 steps", { exact: true })).toBeVisible();
        }
        if (view === "Month" && section === "Overview") {
          const pageBounds = await page.getByRole("heading", { name: /^Health(?: Dashboard)?$/, level: 1 }).evaluate(heading => {
            const page = heading.closest("[style*=chart-card-min-width]");
            if (!page?.parentElement) throw new Error("Missing health page container");
            const bounds = page.getBoundingClientRect();
            const parent = page.parentElement.getBoundingClientRect();
            const contentLeft = parent.left + page.parentElement.clientLeft;
            const contentRight = contentLeft + page.parentElement.clientWidth;
            return { width: bounds.width, leftGap: bounds.left - contentLeft, rightGap: contentRight - bounds.right };
          });
          expect(pageBounds.width).toBeLessThanOrEqual(1152);
          expect(Math.abs(pageBounds.leftGap - pageBounds.rightGap)).toBeLessThanOrEqual(1);
          if (viewportWidth >= 1280) expect(pageBounds.width).toBe(1152);
          const cards = await charts.evaluateAll(elements => elements.map(element => element.parentElement?.getBoundingClientRect().toJSON()));
          expect(cards).toHaveLength(4);
          for (let i = 1; i < cards.length; i++) {
            expect(cards[i].top).toBeGreaterThanOrEqual(cards[i - 1].bottom);
          }
          await expect(page).toHaveScreenshot(`health-dense-${viewportWidth}.png`);
        }
        if (view !== "Month" && section === "Overview" && viewportWidth >= 1280) {
          const cards = await charts.evaluateAll(elements => elements.map(element => element.parentElement?.getBoundingClientRect().toJSON()));
          expect(cards[1].top).toBe(cards[0].top);
          expect(cards[1].left).toBeGreaterThan(cards[0].right);
          expect(cards[2].top).toBeGreaterThanOrEqual(cards[0].bottom);
          expect(cards[3].top).toBe(cards[2].top);
        }
      }
    }
    expect(unexpectedRequests).toEqual([]);
  });
}

test("renders music", async ({ page }) => {
  const albumPeriods: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/music/albums") albumPeriods.push(url.searchParams.get("period") ?? "");
  });
  const unexpectedRequests = await openApp(page, "/music");

  await expect(page).toHaveTitle("Music · Timeline");
  await expect(page.getByRole("heading", { name: "Music", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your listening", level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Top tracks · Last 4 weeks", level: 3 })).toBeAttached();
  await expect(page.getByRole("heading", { name: "Recent plays", level: 3 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Yesterday 1 plays", level: 4 })).toBeVisible();
  await expect(page.locator('a[href="/event/201"]').first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Tracked playlists", level: 2 })).toBeVisible();
  await expect(page.getByRole("link", { name: /Focus Mix/ })).toBeVisible();
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("music-overview.png");
  const response = Promise.withResolvers<void>();
  await page.route("**/api/music/albums*", async route => {
    await response.promise;
    await route.fallback();
  });
  expect(albumPeriods).toEqual([]);
  await page.getByText("Albums", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Top albums · Last 4 weeks" })).toBeAttached();
  await expect.poll(() => albumPeriods).toEqual(["4w"]);
  await expect(page.getByRole("heading", { name: "Recent plays" })).toBeVisible();
  await expect(page.getByText("Artists", { exact: true })).toBeVisible();
  response.resolve();
  const firstAlbum = page.locator('a[href="/event/301"]');
  await expect(firstAlbum).toContainText("Daybreak");
  await expect(firstAlbum).toContainText("16m");
  await expect(firstAlbum).toContainText("4 track plays");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByText("Last 6 months", { exact: true }).click();
  await expect.poll(() => albumPeriods).toEqual(["4w", "6m"]);
  await expect(firstAlbum).toBeVisible();
  await page.getByRole("listitem").filter({ has: firstAlbum }).getByRole("button", { name: "Exclude from top lists" }).click();
  await expect(page.getByRole("button", { name: "Album “Daybreak”" })).toBeVisible();
  await page.getByText("Artists", { exact: true }).click();
  await expect(firstAlbum).toHaveCount(0);
  expect(unexpectedRequests).toEqual([]);
});

test("cached tracks and albums each open at rank one", async ({ page }) => {
  const unexpected = await mockApi(page);
  const rankings = apiResponses["/api/music/rankings"];
  const albums = apiResponses["/api/music/albums"];
  const rows = (start: number) => Array.from({ length: 25 }, (_, i) => ({ rank: i + 1, eventId: start + i }));
  await page.route("**/api/music/rankings*", route => route.fulfill({ json: {
    ...rankings, topTracks: rows(501).map(row => ({ ...rankings.topTracks[0], ...row })),
  } }));
  await page.route("**/api/music/albums*", route => route.fulfill({ json: {
    ...albums, albums: rows(601).map(row => ({ ...albums.albums[0], ...row })),
  } }));
  await page.goto("/music");
  await expect(page.locator('a[href="/event/501"]')).toBeVisible();
  await page.getByText("Albums", { exact: true }).click();
  await page.locator('a[href="/event/625"]').scrollIntoViewIfNeeded();
  await expect(page.locator('a[href="/event/601"]')).not.toBeInViewport();
  await page.getByText("Tracks", { exact: true }).click();
  await expect(page.locator('a[href="/event/501"]')).toBeInViewport();
  expect(unexpected).toEqual([]);
});

test("a recent exclusion supersedes the first pending album request", async ({ page }) => {
  const unexpected = await openApp(page, "/music");
  const first = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const excluded = { id: 1, kind: "album", label: "Daybreak" };
  let requests = 0;
  await page.route("**/api/music/albums*", async route => {
    if (++requests === 1) {
      started.resolve();
      await first.promise;
      return route.fallback();
    }
    await route.fulfill({ json: {
      ...apiResponses["/api/music/albums"], albums: [],
      filter: { exclusions: [excluded], excludePrivateSessions: false },
    } });
  });
  await page.route("**/api/music/exclusions", route => route.fulfill({ json: { exclusion: excluded } }));
  await page.getByText("Albums", { exact: true }).click();
  await started.promise;
  await page.getByRole("button", { name: "Exclude from top lists" }).first().click();
  await page.getByRole("button", { name: "Album “Daybreak”" }).click();
  await expect(page.getByText("No ranked albums in this range.")).toBeVisible();
  first.resolve();
  await expect(page.getByRole("link", { name: /Filtered · 1 excluded/ })).toBeVisible();
  expect(unexpected).toEqual([]);
});

test("updates canvas text when Inter loads and inherits it in map controls", async ({ page }) => {
  type FontProbe = { chartFonts: string[] };
  await page.addInitScript(() => {
    const chartFonts: string[] = [];
    Object.defineProperty(window, "chartFonts", { value: chartFonts });
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      chartFonts.push(this.font);
      return fillText.apply(this, args);
    };
  });
  const fonts = Promise.withResolvers<void>();
  await page.route("**/inter-*.woff2", async (route) => {
    await fonts.promise;
    await route.continue();
  });
  try {
    const unexpectedRequests = await mockApi(page);
    await page.goto("/music/playlist/focus-mix", { waitUntil: "domcontentloaded" });
    await expect(page.locator("canvas")).toBeVisible();
    const chartFonts = () => page.evaluate(() => (window as unknown as FontProbe).chartFonts);
    await expect.poll(async () => (await chartFonts()).length).toBeGreaterThan(0);
    expect((await chartFonts()).some((font) => font.includes("Inter Variable"))).toBe(false);

    fonts.resolve();
    await expectAppReady(page, unexpectedRequests);
    await expect.poll(async () => (await chartFonts()).some((font) => font.includes("Inter Variable"))).toBe(true);

    const mapFonts = await page.evaluate(() => {
      const map = document.createElement("div");
      map.className = "maplibregl-map";
      const control = document.createElement("div");
      control.className = "maplibregl-ctrl maplibregl-ctrl-attrib";
      control.textContent = "Example attribution";
      const popup = document.createElement("div");
      popup.className = "maplibregl-popup";
      popup.textContent = "Example popup";
      map.append(control, popup);
      document.body.append(map);
      const result = [control, popup].map((element) => getComputedStyle(element).fontFamily);
      map.remove();
      return result;
    });
    for (const family of mapFonts) expect(family).toContain('"Inter Variable"');
  } finally {
    fonts.resolve();
  }
});

test("renders a music playlist", async ({ page }) => {
  const unexpectedRequests = await openApp(page, "/music/playlist/focus-mix", {
    fixedTime: false,
  });

  await expect(page).toHaveTitle("Focus Mix · Music · Timeline");
  await expect(page.getByRole("heading", { name: "Focus Mix", level: 1 })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: "Music", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open in Spotify", exact: true })).toBeVisible();
  await expect(page.getByText("Current saves", { exact: true })).toBeVisible();
  await expect(page.getByText("Past 12 months", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: "Backfilled from manual history" })).toBeVisible();
  await expect(page.locator("canvas")).toBeVisible();
  await expectChartsReady(page);
  await expectAppReady(page, unexpectedRequests);

  await expect(page).toHaveScreenshot("music-playlist.png");
});


for (const deviceScaleFactor of [1, 2]) {
  test.describe.parallel(`chart resize DPR ${deviceScaleFactor}`, () => {
    test.use({ deviceScaleFactor });
    for (const view of ["month", "week", "year"] as const) {
      test(`health chart width sweep ${view}`, async ({ page }, testInfo) => {
        test.setTimeout(180_000);
        await installHealthChartProbe(page);
        await mockApi(page);
        const count = view === "month" ? 31 : view === "week" ? 7 : 12;
        const dates = Array.from({ length: count }, (_, i) => new Date(Date.UTC(2025, 11 + (view === "year" ? i : 0), view === "year" ? 15 : 31 + i)).toISOString().slice(0, 10));
        await page.route((url) => url.pathname === "/api/health/stats", route => route.fulfill({ json: {
          ...healthStats,
          sleep: { ...healthStats.sleep, byDay: dates.map((date, i) => ({ ...healthStats.sleep.byDay[i % 3], date,
            duration: (5 + i % 6) * 3600000, startTime: `${date}T01:00:00Z`, endTime: `${date}T08:00:00Z`,
          })), naps: [{ date: dates[1], duration: 3600000, startTime: `${dates[1]}T14:00:00Z`, endTime: `${dates[1]}T15:00:00Z` }] },
          heart: { ...healthStats.heart, byDay: dates.map((date, i) => ({ date, restingHR: 51 + i % 18 })) },
          hrv: { ...healthStats.hrv, byDay: dates.map((date, i) => ({ date, rmssd: 25 + i % 60 })) },
          activity: { ...healthStats.activity, byDay: dates.map((date, i) => ({ date, steps: 1800 + i * 850 })) },
          weight: { ...healthStats.weight, byDay: dates.map((date, i) => ({ date, weight: 168 + i * 0.1 })) },
        } }));
        await page.clock.setSystemTime(new Date("2026-12-15T12:00:00Z"));
        await page.goto(`/health?view=${view}`);
        const regressionWidths = [
          320, 360, 390, 599, 600, 601, 767, 768, 769, 1023, 1024, 1025,
          1094, 1095, 1096, 1097, 1098, 1239, 1240, 1241, 1279, 1280, 1281,
          1440, 1535, 1536, 1537, 1920, 2560,
        ];
        const widths = chartSweep === "smoke" ? regressionWidths : [...new Set([
          ...Array.from({ length: 54 }, (_, i) => 320 + i * 32),
          359, 360, 361, 374, 375, 376, 389, 390, 391,
          599, 600, 601, 639, 640, 641, 767, 768, 769,
          1023, 1024, 1025, 1094, 1095, 1096, 1097, 1098,
          1239, 1240, 1241, 1279, 1280, 1281, 1439, 1440, 1441, 1491, 1492, 1493, 1535, 1536, 1537, 1559, 1560, 1561, 1595, 1596, 1597, 1643, 1644, 1645, 1679, 1680, 1681, 1919, 1920, 1921, 2560,
        ])].sort((a, b) => a - b);
        const failures: { section: string; width: number; frame: number; errors: string[] }[] = [];
        const capturedWidths = new Set<number>();
        for (const section of ["Overview", "Sleep", "Heart", "Activity", "Weight"]) {
          await page.getByRole("button", { name: section, exact: true }).click();
          await expect(page.locator("canvas").first()).toBeVisible();
          await expectChartsReady(page);
          const sectionWidths = section === "Overview" ? [...widths, ...widths.toReversed()] : [320, 360, 390, 599, 600, 601, 768, 1024, 1095, 1096, 1097, 1280, 1440, 1535, 1536, 1537, 1920];
          for (const width of sectionWidths) {
            const resizing = page.viewportSize()?.width !== width;
            if (resizing) {
              await page.evaluate(() => Object.assign(window, { chartViewportResized: false }));
            }
            await page.setViewportSize({ width, height: 1000 });
            if (resizing) {
              // setViewportSize can return before Chromium dispatches the resize.
              // Sample frames for the requested viewport after that event arrives.
              await page.waitForFunction(
                (requestedWidth) => window.innerWidth === requestedWidth
                  && (window as unknown as { chartViewportResized: boolean }).chartViewportResized,
                width,
                { timeout: 5000 },
              );
            }
            const frames = await page.evaluate(async () => {
              type Box = { text: string; left: number; right: number; top: number; bottom: number };
              const probe = window as unknown as { chartTextBoxes: Map<HTMLCanvasElement, Map<string, Box>>; chartMeasuredWidths: WeakMap<Element, number> };
              const result: { frame: number; errors: string[] }[] = [];
              for (let frame = 0; frame < 8; frame++) {
                await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
                const errors: string[] = [];
                for (const [chartIndex, element] of [...document.querySelectorAll('[aria-label="Date chart"]')].entries()) {
                  // ResizeObserver callbacks can follow rAF; inspect the layout
                  // once the browser has delivered them before painting.
                  if (probe.chartMeasuredWidths.get(element) !== element.clientWidth) {
                    if (frame === 7) errors.push(`chart ${chartIndex}: resize was never delivered`);
                    continue;
                  }
                  const canvas = element.querySelector("canvas");
                  if (!canvas) { errors.push(`chart ${chartIndex}: missing canvas`); continue; }
                  const boxes = [...(probe.chartTextBoxes.get(canvas)?.values() ?? [])];
                  if (!boxes.length) errors.push(`chart ${chartIndex}: missing labels`);
                  for (let i = 0; i < boxes.length; i++) {
                    const a = boxes[i];
                    if (a.left < -0.5 || a.top < -0.5 || a.right > canvas.width + 0.5 || a.bottom > canvas.height + 0.5) errors.push(`chart ${chartIndex}: clipped ${a.text}`);
                    for (const b of boxes.slice(i + 1)) {
                      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) errors.push(`chart ${chartIndex}: overlap ${a.text}/${b.text}`);
                    }
                  }
                  if (element.scrollWidth > element.clientWidth) errors.push(`chart ${chartIndex}: overflow (current ${element.clientWidth}, measured ${probe.chartMeasuredWidths.get(element)}, canvas ${canvas.clientWidth})`);
                }
                if (errors.length) result.push({ frame, errors });
              }
              return result;
            });
            failures.push(...frames.map(frame => ({ section, width, ...frame })));
            if (deviceScaleFactor === 1 && view === "month" && section === "Overview"
              && [1095, 1096, 1535, 1536].includes(width) && !capturedWidths.has(width)) {
              capturedWidths.add(width);
              await page.screenshot({ path: testInfo.outputPath(`health-breakpoint-${width}.png`) });
            }
          }
        }
        await testInfo.attach(`width-sweep-${view}`, { body: JSON.stringify({ chartSweep, widths, failures }, null, 2), contentType: "application/json" });
        expect(failures.slice(0, 12), `${failures.length} failing frames`).toEqual([]);
      });
    }
  });
}

for (const width of [390, 1096, 1536]) {
  test(`switches health resolution atomically at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await installHealthChartProbe(page);
    await mockApi(page);
    const release = new Map<string, () => Promise<void>>();
    await page.route(url => url.pathname === "/api/health/stats", async route => {
      const view = new URL(route.request().url()).searchParams.get("view");
      const count = view === "week" ? 7 : view === "year" ? 12 : 31;
      const value = view === "week" ? 2222 : view === "year" ? 3333 : 1111;
      const respond = () => route.fulfill({ json: {
        ...healthStats,
        activity: { ...healthStats.activity, avgSteps: value, totalSteps: value * count,
          byDay: Array.from({ length: count }, (_, i) => ({
            date: new Date(Date.UTC(2026, view === "year" ? i : 0, view === "year" ? 15 : i + 1)).toISOString().slice(0, 10),
            steps: value,
          })),
        },
      } });
      if (view === "month") await respond();
      else release.set(view ?? "", respond);
    });
    await page.goto("/health?view=month&section=activity");
    await expect(page.getByText("1,111", { exact: true })).toBeVisible();
    await expect(page.locator("canvas")).toBeVisible();
    await expectChartsReady(page);
    const readChart = () => page.evaluate(() => {
      type Box = { text: string; left: number; right: number; top: number; bottom: number };
      const probe = window as unknown as { chartTextBoxes: Map<HTMLCanvasElement, Map<string, Box>> };
      const region = document.querySelector<HTMLElement>('[aria-label="Date chart"]');
      const canvas = region?.querySelector("canvas");
      if (!region || !canvas) throw new Error("Missing date chart");
      const boxes = [...(probe.chartTextBoxes.get(canvas)?.values() ?? [])];
      const errors: string[] = [];
      for (const [i, a] of boxes.entries()) {
        if (a.left < -0.5 || a.right > canvas.width + 0.5 || a.top < -0.5 || a.bottom > canvas.height + 0.5) errors.push(`clipped ${a.text}`);
        for (const b of boxes.slice(i + 1)) {
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) errors.push(`overlap ${a.text}/${b.text}`);
        }
      }
      return { boxes, errors, height: region.clientHeight, canvasHeight: canvas.clientHeight, canvasWidth: canvas.clientWidth };
    });
    const month = await readChart();
    expect(month.boxes.length).toBeGreaterThan(0);
    for (const view of ["week", "year"]) {
      const before = await readChart();
      await page.locator("label").filter({ hasText: view === "week" ? /^Week$/ : /^Year$/ }).click();
      await expect.poll(() => release.has(view)).toBe(true);
      await expect(page.getByRole("status")).toHaveText("Loading health data...");
      for (let frame = 0; frame < 4; frame++) {
        await page.evaluate(() => new Promise(requestAnimationFrame));
        expect(await readChart()).toEqual(before);
      }
      const respond = release.get(view);
      if (!respond) throw new Error(`Missing ${view} request`);
      await respond();
      await expect(page.getByText(view === "week" ? "2,222" : "3,333", { exact: true })).toBeVisible();
      let settled: Awaited<ReturnType<typeof readChart>> | undefined;
      for (let frame = 0; frame < 8; frame++) {
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))));
        const current = await readChart();
        expect(current.errors).toEqual([]);
        expect(current.canvasHeight).toBe(current.height);
        expect(current.boxes.some(box => box.text === (view === "week" ? "Thu" : "Mar"))).toBe(true);
        if (settled) expect(current).toEqual(settled);
        settled = current;
      }
    }
    await page.locator("label").filter({ hasText: /^Month$/ }).click();
    await expect(page.getByText("1,111", { exact: true })).toBeVisible();
    expect(await readChart()).toEqual(month);
  });
}

test("Claude export manifest keeps links local and uploads only the completed parts", async ({ page, context }) => {
  const unexpected = await mockApi(page);
  // Keep the picker well below the fold in Sync's own scrolling pane.
  const { scheduler, ...status } = apiResponses["/api/status"];
  const sources = Array.from({ length: 19 }, (_, i) => ({ ...scheduler.sources[0], source: `source-${i}` }));
  await page.route("**/api/status", route => route.fulfill({ json: { ...status, scheduler: { ...scheduler, sources } } }));
  const inbox = apiResponses["/api/inbox/sources"];
  await page.route("**/api/inbox/sources", route => route.fulfill({ json: {
    ...inbox, sources: [
      { ...inbox.sources[0], parser: "claude", name: "claude", patterns: ["*.zip"] },
      { ...inbox.sources[0], parser: "claude", name: "remote", type: "rclone", patterns: ["*"] },
      { ...inbox.sources[0], parser: "claude", name: "unconfigured", account: null },
      ...inbox.sources,
    ],
  } }));
  const downloads: string[] = [];
  await context.route("https://claude.ai/**", route => {
    downloads.push(route.request().url());
    expect(route.request().headers().referer).toBeUndefined();
    return route.fulfill({ body: "Synthetic ZIP", contentType: "application/zip" });
  });
  const uploads: string[] = [];
  await page.route("**/api/inbox/upload", route => {
    uploads.push(route.request().postData() ?? "");
    if (uploads.length === 1) return route.fulfill({ status: 400, json: { message: "Incomplete ZIP" } });
    return route.fulfill({ json: { success: true, message: "Processing queued", jobId: 123 } });
  });
  await page.route("**/api/jobs/123", route => route.fulfill({ json: {
    job: { id: 123, status: "succeeded", result: { filesProcessed: 1, eventsAdded: 4 } },
  } }));
  const data_files = ["projects", "memories", "conversations", "conversations", "feedback", "claude_code_cloud"].map((category, i) => {
    const part = i === 3 ? 1 : 0;
    const path = i === 0 ? "synthetic-0" : `00000000-0000-4000-8000-000000000000/12345678/${String(i).padStart(32, "0")}`;
    return { category, part, filename: `${category}-00${part}.zip`, export_url: `https://claude.ai/export/${path}` };
  });
  const json = JSON.stringify({ version: "1.0", created_at: new Date().toISOString(), total_files: data_files.length, data_files });
  const selectManifest = (text: string) => page.locator("#file-upload").setInputFiles({
    name: "export.json", buffer: Buffer.from(text), mimeType: "application/json",
  });
  await page.goto("/sync");
  for (const target of ["remote", "unconfigured"]) {
    await page.getByRole("button", { name: `Import ${target}`, exact: true }).click();
    await selectManifest(json);
    await expect(page.getByText(/Choose a local Claude inbox/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Import ZIP", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Sources", exact: true }).click();
  }
  await page.getByRole("button", { name: "Import claude", exact: true }).click();
  for (const invalid of ["https://claude.ai.example.com/export/a", "https://claude.ai/export/a/../b",
    "https://claude.ai/export/a//b", "https://claude.ai/export/a/%2e%2e/b", "https://claude.ai/export/a/b?query",
    "https://claude.ai/export/", "https://claude.ai/export/a/", "https://claude.ai/export/a/b#fragment"]) {
    await selectManifest(json.replace(data_files[0].export_url, invalid));
    await expect(page.getByText("Invalid Claude download link for projects-000.zip.")).toBeVisible();
  }
  await selectManifest(json.replace(data_files[1].export_url, data_files[0].export_url));
  await expect(page.getByText("Duplicate Claude download link for memories-000.zip.")).toBeVisible();
  await selectManifest(json);
  await page.getByText("2 categories skipped").click();
  await expect(page.getByText("feedback, claude_code_cloud")).toBeVisible();
  const button = page.getByRole("button", { name: "Import ZIPs" });
  await expect(button).toBeDisabled();
  expect(downloads).toEqual([]);
  expect(uploads).toEqual([]);
  await page.getByRole("button", { name: "Download conversations-000.zip" }).click();
  await expect.poll(() => downloads).toEqual([data_files[2].export_url]);
  await page.getByRole("button", { name: "Retry download conversations-000.zip" }).click();
  await expect.poll(() => downloads).toHaveLength(2);
  const input = page.getByLabel(/Select or drop ZIPs/);
  const parts = data_files.slice(0, 4).map(row => ({ name: row.filename, buffer: Buffer.from("sample"), mimeType: "application/zip" }));
  const picker = page.getByText("Select or drop ZIPs");
  await picker.evaluate(el => el.scrollIntoView({ block: "center" }));
  const choosing = page.waitForEvent("filechooser");
  await picker.click();
  await (await choosing).setFiles(parts.slice(0, 3));
  await expect(page.getByText("3 of 4 selected")).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(button).toBeDisabled();
  const copy = { ...parts[0], name: "projects-000 (1).zip" };
  await input.setInputFiles([...parts, copy]);
  await expect(page.getByText(/Choose just one copy/)).toBeVisible();
  await expect(button).toBeDisabled();
  await expect(page.getByText("3 of 4 selected")).toBeVisible();
  await input.setInputFiles(parts[3]);
  await button.click();
  await expect(page.getByText("Incomplete ZIP")).toBeVisible();
  await page.getByRole("button", { name: "Remove projects-000.zip" }).click();
  await expect(page.getByText("Incomplete ZIP")).toHaveCount(0);
  await expect(button).toBeDisabled();
  await input.setInputFiles({ ...copy, name: "projects-000-2.zip" });
  await button.click();
  await expect(page.getByText(/Processed 1 file.*4 events/)).toBeVisible();
  expect(uploads).toHaveLength(2);
  expect(uploads.join("")).not.toMatch(/export\.json|claude\.ai|synthetic-|feedback|claude_code_cloud/);
  for (const segment of new URL(data_files[2].export_url).pathname.split("/").slice(2)) {
    expect(uploads.join("")).not.toContain(segment);
  }
  for (const part of parts) expect(uploads[0]).toContain(`filename="${part.name}"`);
  await page.getByRole("button", { name: "Import another" }).click();
  await selectManifest(json);
  await expect(button).toBeVisible();
  await page.getByRole("button", { name: "Sources", exact: true }).click();
  await page.getByRole("button", { name: "Import phone-sms" }).click();
  await expect(button).toHaveCount(0);
  await expect(page.locator("#file-upload")).toHaveValue("");
  expect(unexpected).toEqual([]);
});

test("Claude download check is explicit and leaves the manual importer available", async ({ page }) => {
  await mockApi(page);
  const inbox = apiResponses["/api/inbox/sources"];
  await page.route("**/api/inbox/sources", route => route.fulfill({ json: {
    ...inbox, claudeDownloads: true, sources: [{ ...inbox.sources[0], parser: "claude", name: "claude", patterns: ["*.zip"] }],
  } }));
  let requests = 0;
  await page.route("**/api/inbox/claude/download-check", route => {
    requests++;
    expect(route.request().method()).toBe("POST");
    expect(route.request().postData()).toBeNull();
    expect(route.request().headers()["x-timeline-download-check"]).toBe("1");
    return route.fulfill({ status: 503, json: { message: "Test download unavailable" } });
  });
  await page.goto("/sync");
  await page.getByRole("button", { name: "Import claude", exact: true }).click();
  await page.getByText("Download settings").click();
  expect(requests).toBe(0);
  await page.getByRole("button", { name: "Run test on Mac" }).click();
  await expect(page.getByText("Test download unavailable")).toBeVisible();
  await expect(page.getByLabel("Claude export JSON or ZIP")).toBeEnabled();
  expect(requests).toBe(1);
});

test("Claude automatic import sends only listed parts on click and tracks the inbox job", async ({ page }) => {
  const unexpected = await mockApi(page);
  const inbox = apiResponses["/api/inbox/sources"];
  await page.route("**/api/inbox/sources", route => route.fulfill({ json: {
    ...inbox, claudeDownloads: true,
    sources: [{ ...inbox.sources[0], parser: "claude", name: "claude", account: "example", patterns: ["*.zip"] }],
  } }));
  const data_files = ["projects", "memories", "feedback"].map(category => ({
    category, part: 0, filename: category + "-000.zip", export_url: "https://claude.ai/export/synthetic/part/" + category,
  }));
  const created = new Date();
  const select = () => page.locator("#file-upload").setInputFiles({
    name: "export.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: "1.0", created_at: created.toISOString(), total_files: 3, data_files })),
  });
  let attempts = 0;
  await page.route("**/api/inbox/claude/collect", route => {
    attempts++;
    expect(route.request().headers()["x-timeline-collect"]).toBe("1");
    expect(route.request().postDataJSON()).toEqual({
      source: "claude", account: "example", expires: created.getTime() + 86400000,
      parts: data_files.slice(0, 2).map(row => ({ filename: row.filename, url: row.export_url })),
    });
    const body = attempts === 1 ? '{"index":0}\n\n{"success":false,"message":"Check Downloads"}\n'
      : '{"index":0}\n{"index":1}\n{"index":2}\n{"success":true,"message":"Queued","jobId":123}\n';
    return route.fulfill({ contentType: "application/x-ndjson", body });
  });
  await page.route("**/api/jobs/123", route => route.fulfill({ json: {
    job: { id: 123, status: "succeeded", result: { filesProcessed: 1, eventsAdded: 4 } },
  } }));
  await page.goto("/sync");
  await page.getByRole("button", { name: "Import claude", exact: true }).click();
  await select();
  const run = page.getByRole("button", { name: "Download and import" });
  await expect(run).toBeVisible();
  expect(attempts).toBe(0);
  await run.click();
  await expect(page.getByText("Check Downloads", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry download projects-000.zip" })).toBeEnabled();
  await expect(page.getByLabel(/Select or drop ZIPs/)).toBeEnabled();
  await expect(run).toHaveCount(0);
  await select();
  await run.click();
  await expect(page.getByText(/Processed 1 file.*4 events/)).toBeVisible();
  await expect(page.getByText("Import complete")).toBeVisible();
  expect(attempts).toBe(2);
  expect(unexpected).toEqual([]);
});

test("Claude progress locks the destination and Stop restores manual selection", async ({ page }) => {
  await mockApi(page);
  const inbox = apiResponses["/api/inbox/sources"];
  await page.route("**/api/inbox/sources", route => route.fulfill({ json: {
    ...inbox, claudeDownloads: true,
    sources: [{ ...inbox.sources[0], parser: "claude", name: "claude", patterns: ["*.zip"] }],
  } }));
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (url, options) => {
      if (!String(url).endsWith("/api/inbox/claude/collect")) return original(url, options);
      return new Response(new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('{"index":0}\n{"ind'));
          controller.enqueue(encoder.encode('ex":1}\n'));
          options?.signal?.addEventListener("abort", () => controller.error(new DOMException("Stopped", "AbortError")));
        },
      }));
    };
  });
  await page.goto("/sync");
  await page.getByRole("button", { name: "Import claude", exact: true }).click();
  const data_files = ["projects", "memories", "conversations"].map(category => ({
    category, part: 0, filename: category + "-000.zip", export_url: "https://claude.ai/export/test/" + category,
  }));
  await page.locator("#file-upload").setInputFiles({
    name: "export.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ version: "1.0", created_at: new Date().toISOString(), total_files: 3, data_files })),
  });
  await page.getByRole("button", { name: "Download and import" }).click();
  await expect(page.getByText(/Downloading 2 of 3/)).toBeVisible();
  const source = page.getByRole("button", { name: "Sources", exact: true });
  await expect(source).toBeDisabled();
  await expect(page.getByText("Verified", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText(/Stopped. A download/)).toBeVisible();
  await expect(source).toBeEnabled();
  await expect(page.getByLabel(/Select or drop ZIPs/)).toBeEnabled();
  await expect(page.getByText("Verified", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Select from Downloads")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry download projects-000.zip" })).toHaveCount(0);
  const remaining = page.getByRole("button", { name: "Download conversations-000.zip" });
  await expect(remaining).toBeVisible();

  // Drop on the Change header, then the part list, without replacing the manifest.
  async function drop(target: Locator, filename: string) {
    const cancelled = await target.evaluate((element, name) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(["sample"], name, { type: "application/zip" }));
      return !element.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
    }, filename);
    expect(cancelled).toBe(true);
  }
  await drop(page.getByText("Change", { exact: true }), "projects-000.zip");
  await expect(page.getByText("1 of 3 selected")).toBeVisible();
  await expect(remaining).toBeVisible();
  await drop(page.getByText("Selected · Remove"), "memories-000.zip");
  await expect(page.getByText("2 of 3 selected")).toBeVisible();
  await expect(remaining).toBeVisible();
  await drop(page.getByText("Select or drop ZIPs"), "conversations-000.zip");
  await expect(page.getByText("3 of 3 selected")).toBeVisible();
  await expect(page.getByText("Download parts manually")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Import ZIPs" })).toBeEnabled();
});

test("Sync picker accepts Claude ZIPs together or singly and keeps other imports separate", async ({ page }) => {
  const unexpected = await mockApi(page);
  const inbox = apiResponses["/api/inbox/sources"];
  await page.route("**/api/inbox/sources", route => route.fulfill({ json: {
    ...inbox, claudeDownloads: true, sources: [
      { ...inbox.sources[0], parser: "claude", name: "claude", patterns: ["*.zip"] }, ...inbox.sources,
    ],
  } }));
  const uploads: string[] = [];
  await page.route("**/api/inbox/upload", route => {
    uploads.push(route.request().postData() ?? "");
    return route.fulfill({ json: { success: true, message: "Queued", jobId: 123 } });
  });
  await page.route("**/api/jobs/123", route => route.fulfill({ json: {
    job: { id: 123, status: "succeeded", result: { filesProcessed: 1, eventsAdded: 4 } },
  } }));
  await page.setViewportSize({ width: 320, height: 665 });
  await page.goto("/sync");
  const search = page.getByRole("searchbox", { name: "Find a source" });
  await search.fill("claude");
  await expect(page.getByRole("button", { name: "Import phone-sms" })).toHaveCount(0);
  await page.getByRole("button", { name: "Import claude" }).click();
  const input = page.locator("#file-upload");
  const file = (name: string) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from("synthetic") });
  const part = file("projects-000.zip");
  for (const extra of ["export.json", "projects-000 (1).zip", "conversations-001.zip"]) {
    await input.setInputFiles([part, file(extra)]);
    await expect(page.getByRole("alert")).toContainText("Choose one JSON");
  }
  expect(uploads).toEqual([]);
  await input.setInputFiles([part, file("conversations-000 (2).zip")]);
  await expect(page.getByText("2 ZIPs selected")).toBeVisible();
  await expect(page.getByText(part.name, { exact: true })).toBeVisible();
  await expect(page.getByText("conversations-000 (2).zip")).toBeVisible();
  await page.getByRole("button", { name: "Import 2 ZIPs" }).click();
  await expect(page.getByText("Import complete")).toBeVisible();
  expect(uploads[0]).toContain("conversations-000.zip,projects-000.zip");
  await page.getByRole("button", { name: "Import another" }).click();
  await input.setInputFiles(part);
  await page.getByRole("button", { name: "Import ZIP" }).click();
  await expect(page.getByText("Import complete")).toBeVisible();
  expect(uploads[1]).toContain('name="file"; filename="projects-000.zip"');
  await page.getByRole("button", { name: "Done" }).click();
  await search.clear();
  await page.getByRole("button", { name: "Import phone-sms" }).click();
  const backup = file("sms-backup-20260131-123456.xml");
  await input.setInputFiles(backup);
  const name = page.getByText(backup.name, { exact: true });
  await expect(name).toHaveCount(1);
  expect(await name.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const picker = page.locator("label").filter({ has: input });
  await expect(picker.getByText(`${backup.buffer.length} B`)).toBeVisible();
  const choosing = page.waitForEvent("filechooser");
  await picker.getByText("Change").click();
  await (await choosing).setFiles(file("sample.xml"));
  await expect(name).toHaveCount(0);
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await expect(page.getByText("Import complete")).toBeVisible();
  expect(uploads[2]).toContain("phone-sms");
  expect(uploads[2]).toContain('filename="sample.xml"');
  await page.getByRole("button", { name: "View activity" }).click();
  await expect(page.getByText("Recent Activity")).toBeVisible();
  expect(unexpected).toEqual([]);
});

test("Gmail groups daily mail, opens a thread and searches excerpts privately", async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.setViewportSize({ width: 690, height: 780 });
  await page.route("**/api/identities/resolve", route => route.fulfill({ json: { resolved: {} } }));
  const owner = "Alex <alex@example.com>";
  const alice = "Alice Chen <alice@example.com>";
  const message = (time: string, sent: boolean, excerpt: string) => ({
    time: time + ":00.000Z", subject: sent ? "Saturday walk" : "Re: Saturday walk", sent, from: sent ? owner : alice, to: [sent ? alice : owner], excerpt,
  });
  const threads = [
    { id: "abcd", subject: "Saturday walk", messages: [
      message("2025-01-14T12:10", true, "Would you like to walk along the river this weekend?"),
      message("2025-01-15T08:35", false, "Saturday works. Shall we meet at the footbridge?"),
      message("2025-01-15T09:12", true, "Perfect. I’ll bring coffee and the trail map."),
      message("2025-01-15T09:23", false, "See you there at ten!"),
    ] },
    { id: "ef01", subject: "Book club", messages: [
      { ...message("2025-01-15T08:05", true, "I’ve reserved the upstairs room for Thursday."), subject: "Book club" },
    ] },
  ];
  await page.route(url => url.pathname === "/api/day", route => route.fulfill({ json: {
    ...apiResponses["/api/day"], gmailAvailable: true, events: conversationEvents.slice(0, 4),
  } }));
  await page.route("**/api/gmail/preview*", route => route.fulfill({ json: { syncedAt: TEST_DATE, threads } }));
  let connected = true;
  await page.route("**/api/sync/sources/gmail/disconnect", route => {
    connected = false;
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/sync/sources", route => route.fulfill({ json: { sources: [{
    ...apiResponses["/api/sync/sources"].sources[0], name: "gmail", authStatus: connected ? "connected" : "not-configured",
    description: "Preview recent Gmail conversations you’ve participated in",
  }] } }));
  await page.goto(`/?date=${TEST_DATE}`);
  const preview = page.getByRole("region", { name: "Gmail preview" });
  const walk = preview.getByRole("button", { name: /Saturday walk/ });
  await expect(preview.getByText("UTC")).toBeVisible();
  await expect(walk).toContainText("Alice Chen3");
  await expect(walk.locator("time")).toHaveText("09:23");
  await expect(walk).toContainText("See you there at ten!");
  await walk.click();
  const reader = page.getByRole("dialog");
  await expect(reader).toContainText("river this weekend");
  await expect(reader.locator("time").first()).toHaveText("14 Jan 12:10");
  await expect(reader.getByRole("link", { name: /Open in Gmail/ })).toHaveAttribute("href", "https://mail.google.com/mail/#all/abcd");
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(reader).toHaveCount(0);
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(reader).toContainText("river this weekend");
  await page.keyboard.press("Escape");
  await preview.getByRole("link", { name: /Search recent mail/ }).click();
  const search = page.getByRole("searchbox", { name: "Search recent Gmail" });
  await search.fill("Re: Saturday");
  await expect(walk).toBeVisible();
  await search.fill("TRAIL");
  await expect(walk).toBeVisible();
  await expect(walk.locator("time")).toHaveText("15 Jan 09:23");
  await expect(preview).not.toContainText("Book club");
  await search.fill("alice@example.com");
  await expect(preview).toContainText("Book club");
  await page.getByRole("navigation", { name: "Source sections" }).getByText("Settings").click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByText("Disconnect and clear preview").click();
  await expect(page.getByRole("button", { name: "Connect with Google" })).toBeDisabled();
  await expect(page.getByLabel("Google web client JSON")).toBeVisible();
  await expectAppReady(page, unexpected);
});

test("a delivery link shows the agent follow on a phone and waits for Stop", async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.setViewportSize({ width: 360, height: 720 });
  await page.route("**/api/events/123", route => route.fulfill({ json: {
    event: { ...conversationEvents[0], id: 123, source: "discord", conversation_id: "study-group" },
  } }));
  await page.route("**/api/conversation?*", route => route.fulfill({ json: {
    ...apiResponses["/api/conversation"],
    events: conversationEvents.slice(0, 3).reverse().map(event => ({ ...event, type: "message:guild" })),
  } }));
  let active = true;
  const delivered = { agent: true, lastAccepted: "2025-01-15T09:30:00Z", problem: "The T3 link expired." };
  let stops = 0;
  await page.route("**/api/discord/subscription?*", async route => {
    const request = route.request();
    expect(new URL(request.url()).searchParams.get("conversationId")).toBe("study-group");
    if (request.method() === "DELETE") {
      expect(request.postDataJSON()).toEqual({ stop: "test-id" });
      if (++stops === 1) return route.fulfill({ status: 500, json: { error: "Couldn’t stop following." } });
      active = false;
    }
    await route.fulfill({ json: { rows: active ? [{ id: "test-id", ...delivered }] : [] } });
  });
  const section = page.getByRole("region", { name: "T3 Code" });
  // A statistics outage must not hide the control for stopping deliveries.
  await page.route("**/api/conversation/stats?*", route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
  await page.goto("/event/123?panel=t3");
  await expect(section).toContainText("Started by an agent");
  await expect(section.getByRole("button", { name: "Stop following" })).toBeInViewport();
  expect(stops).toBe(0);
  await expect(section).toContainText("Needs attention");
  await expect(section).toContainText("The T3 link expired.");
  await expect(section.locator("time")).toHaveText("15 Jan 2025");
  await expect(section.locator("time")).toHaveAttribute("datetime", "2025-01-15T09:30:00Z");
  const stop = section.getByRole("button", { name: "Stop following" });
  await stop.click();
  await expect(section.getByRole("alert").filter({ hasText: "Couldn’t stop following." })).toBeVisible();
  await stop.click();
  await expect(page.locator(":focus")).toHaveText("Not following");
  await expect(section.getByRole("alert")).toHaveCount(0);
  expect(active).toBe(false);
  expect(unexpected).toEqual([]);
});

test("refreshes Discord delivery without stopping a replacement follow", async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.clock.install();
  await page.route("**/api/conversation?*", route => route.fulfill({ json: {
    ...apiResponses["/api/conversation"],
    events: conversationEvents.slice(0, 3).reverse().map(event => ({ ...event, type: "message:guild" })),
  } }));
  const stopped: string[] = [];
  const received = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let id = "original";
  let delivered: string | null = null;
  await page.route("**/api/discord/subscription?*", async route => {
    const request = route.request();
    const iconFor = new URL(request.url()).searchParams.get("iconFor");
    if (iconFor) return route.fulfill({ json: { icon: iconFor === "original" ? null : { kind: "emoji", emoji: "📖" } } });
    if (request.method() === "DELETE") {
      const { stop } = request.postDataJSON();
      stopped.push(stop);
      if (stop !== id) return route.fulfill({ status: 409, json: { error: "Subscription changed." } });
      received.resolve();
      await finish.promise;
      id = "";
    }
    return route.fulfill({ json: { rows: id ? [{ id, lastAccepted: delivered, problem: null,
      target: { project: { id: "study", title: "Study" }, chat: { id, title: id } } }] : [] } });
  });
  await page.goto("/conversation/discord/study-group");
  const section = page.getByRole("region", { name: "T3 Code" });
  await expect(section).toContainText("original");
  await expect(section.getByText("SY", { exact: true })).toBeVisible();
  delivered = "2025-01-15T09:30:00Z";
  await page.clock.fastForward(61_000);
  await expect(section.locator("time")).toHaveAttribute("datetime", delivered);
  id = "replacement";
  const stop = section.getByRole("button", { name: "Stop following" });
  await stop.click();
  await expect(section).toContainText("replacement");
  await expect(section.getByText("📖")).toBeVisible();
  await expect(section.getByRole("alert")).toHaveText("Subscription changed.");
  expect(stopped).toEqual(["original"]);
  await stop.click();
  await received.promise;
  const media = page.getByRole("button", { name: "Media", exact: true });
  await media.focus();
  finish.resolve();
  await expect(section).toContainText("Not following");
  await page.clock.fastForward(100);
  await expect(media).toBeFocused();
  expect(stopped).toEqual(["original", "replacement"]);
  expect(unexpected).toEqual([]);
});

test("the Discord DM follow dialog explains which names and messages reach T3", async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.route("**/api/conversation?*", route => route.fulfill({ json: {
    ...apiResponses["/api/conversation"], title: "Alice",
    events: [conversationEvent(1001, "2025-01-15T09:00:00.000Z", "alice", "Hello", { type: "message:dm" })],
  } }));
  await page.route("**/api/discord/subscription?*destinations=*", route => route.fulfill({ json: [] }));
  await page.goto("/conversation/discord/study-group");
  await page.getByRole("button", { name: "Follow in T3 Code" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("the conversation name, Discord usernames, linked contact names, which messages are yours");
  await expect(dialog).toContainText("No older history, calls, files or reactions.");
  await expect(dialog).not.toContainText("server");
  expect(unexpected).toEqual([]);
});

test("chooses an existing T3 chat for Discord without a webhook", async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.route("**/api/conversation?*", route => route.fulfill({ json: {
    ...apiResponses["/api/conversation"],
    events: conversationEvents.slice(0, 3).reverse().map(event => ({ ...event, type: "message:guild" })),
  } }));
  const project = { id: "outside", title: "Evening classes" };
  const chat = { id: "exam", title: "Exam planning" };
  const target = { project, chat };
  const changes: unknown[] = [];
  await page.route("**/api/discord/subscription?*", async route => {
    const request = route.request();
    const params = new URL(request.url()).searchParams;
    if (params.get("iconFor") === "follow") return route.fulfill({ json: { icon: { kind: "emoji", emoji: "📚" } } });
    if (params.has("destinations")) {
      const id = params.get("projectId");
      return route.fulfill({ json: id ? (id === project.id ? [chat, { id: "second", title: "Exam  planning" }] : []) : [{ id: "other", title: "Other" }, { ...project, icon: { kind: "emoji", emoji: "📚" } }] });
    }
    if (request.method() !== "GET") changes.push(request.postDataJSON());
    return route.fulfill({ json: { direct: true, rows: changes.length === 1 ? [{ id: "follow", target, lastAccepted: null, problem: null }] : [] } });
  });
  await page.goto("/conversation/discord/study-group");
  await page.getByRole("button", { name: "Follow in T3 Code" }).click();
  const dialog = page.getByRole("dialog");
  const start = dialog.getByRole("button", { name: "Start following" });
  const projects = dialog.getByRole("button", { name: /^Project / });
  const chats = dialog.getByRole("button", { name: /^Chat / });
  await expect(start).toBeDisabled();
  await projects.press("ArrowDown");
  await expect(page.getByRole("option", { name: project.title })).toContainText("📚");
  await expect(page.getByRole("option", { name: "Other" })).toBeFocused();
  await expect(page.getByRole("option", { name: "Other" }).locator("svg text")).toHaveText("OR");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(projects).toContainText("📚");
  await chats.click();
  await page.getByRole("option", { name: "Exam planning · exam" }).click();
  await expect(chats).toContainText("Exam planning · exam");
  await expect(dialog).toContainText("server, channel and thread names, usernames, linked contact names (including which is you), times and text");
  await expect(start).toBeEnabled();
  await projects.click();
  await page.getByRole("option", { name: "Other" }).click();
  await expect(start).toBeDisabled();
  await expect(chats).toHaveText("No available chats");
  await page.setViewportSize({ width: 360, height: 720 });
  await projects.click();
  await page.getByRole("option", { name: project.title }).click();
  await chats.click();
  await page.getByRole("option", { name: "Exam planning · exam" }).click();
  expect(changes).toEqual([]);
  await start.click();
  await expect(dialog).toHaveCount(0);
  const section = page.getByRole("region", { name: "T3 Code" });
  await expect(page.locator(":focus")).toHaveText("Add chat");
  await expect(section.getByText(chat.title, { exact: true })).toBeVisible();
  await expect(section.getByText(project.title, { exact: true })).toBeVisible();
  await expect(section.getByText("📚")).toBeVisible();
  await section.getByRole("button", { name: "Stop following" }).click();
  await expect(section).toContainText("Not following");
  await expect(section.getByText("📚")).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  expect(changes).toEqual([{ target }, { stop: "follow" }]);
  expect(unexpected).toEqual([]);
});

for (const direct of [false, true]) for (const automatic of [true, false]) test(
  `Gmail search needs approval for ${direct ? "T3 links" : "manual pickup"} (${automatic ? "automatic" : "review first"})`, async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.setViewportSize({ width: 395, height: 844 });
  const id = "f30c1946-26f4-44ef-a86d-b6726c8bc97a";
  const t3 = { environment: "11111111-1111-4111-8111-111111111111", project: "personal", thread: "thread:import:bike-1248cdea" };
  const target = { environmentId: t3.environment, project: { id: t3.project, title: "Personal" }, chat: { id: t3.thread, title: "Bike repairs" } };
  const review = {
    id, target: direct ? target : undefined,
    purpose: "Find the brake pads I ordered for my bike.",
    query: '"brake pads" {receipt order invoice}',
    account: "alex@example.com", connection: "T3 Code", expires: Date.now() + 600000,
  };
  const items = [
    { id: "first", date: "2025-04-01", subject: "Your order has shipped", from: "North Cycles <orders@example.com>",
      excerpt: "On its way to you today: 1 × B05S resin brake pads, 2 × inner tubes." },
    { id: "second", date: "2024-08-27", subject: "Bike service receipt", from: "Bike Works <shop@example.com>",
      excerpt: "We adjusted your gears and checked the brake pads. Your next service is due in six months." },
  ];
  const mailText = { id: "reviewed", text: "Order summary\nBrake pads £24 <img src=x>", truncated: false };
  const actions: unknown[] = [];
  if (direct) await page.clock.install();
  const sending = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  await page.route("**/api/gmail/review", async route => {
    const body = route.request().postDataJSON();
    actions.push(body);
    if (body.action === "review" || body.action === "open") return route.fulfill({ json: review });
    if (body.action === "search") return route.fulfill({ json: { ...review, results: { items, more: false } } });
    if (body.action === "preview") return route.fulfill({ json: {
      ...review, results: { items: [{ ...items[0], body: mailText }], more: false },
    } });
    if (body.action === "share" && body.selected?.includes(mailText.id)) return route.fulfill({ json: { tooLarge: true } });
    if (direct) {
      sending.resolve();
      await sent.promise;
    } else if (body.action === "share" || body.action === "sendOnce") {
      return route.fulfill({ json: { waiting: true, expires: review.expires } });
    }
    return route.fulfill({ json: { done: true } });
  });
  const { purpose, query } = review;
  const firstAction = direct ? { action: "open", t3, purpose, query } : { action: "review", id };
  const fragment = direct ? "t3?" + new URLSearchParams({ ...t3, purpose, query }) : id;
  await page.goto("/gmail/review#" + fragment);
  if (direct) await expect(page.getByRole("link", { name: /Bike repairs/ })).toHaveAttribute("href",
    "t3code://threads/" + t3.environment + "/thread%3Aimport%3Abike-1248cdea");
  if (direct) await expect(page.getByText("…1248cdea")).toBeVisible();
  if (direct) await expect(page.getByText(/can’t verify who created this link/)).toBeVisible();
  await expect(page.getByText(review.query)).toBeVisible();
  expect(actions).toEqual([firstAction]);
  const sendOnce = page.getByRole("button", { name: direct ? "Search & send once" : "Search & share once" });
  await expect(sendOnce).toBeVisible();
  await expect(page.getByText("up to 10 matching emails")).toBeVisible();
  if (automatic) {
    await sendOnce.click();
    if (direct) {
      await sending.promise;
      await expect(page.getByRole("button", { name: "Searching and sharing…" })).toBeDisabled();
      await page.clock.fastForward(601_000);
      sent.resolve();
    }
    await expect(page.getByText(direct ? /Sent to T3 Code/ : /Ready to collect/)).toBeVisible();
    expect(actions).toEqual([firstAction, { id, action: "sendOnce" }]);
    expect(unexpected).toEqual([]);
    return;
  }
  await page.getByRole("button", { name: "Review results first" }).click();
  await expect(sendOnce).toHaveCount(0);
  const preview = page.getByRole("button", { name: "Review text" });
  const share = page.getByRole("button", { name: direct ? "Send & continue" : "Share", exact: true });
  await expect(preview).toBeDisabled();
  await page.getByRole("checkbox", { name: /Your order/ }).check();
  await expect(share).toHaveCount(0);
  await preview.click();
  await expect(page.getByText(mailText.text)).toBeVisible();
  await expect(page.getByText(items[1].subject)).toHaveCount(0);
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("checkbox", { name: /Your order/ })).toBeChecked();
  await preview.click();
  await share.click();
  await expect(page.getByText(/Too much text/)).toBeVisible();
  await page.getByRole("button", { name: "Use excerpt" }).click();
  await expect(page.getByText(items[0].excerpt)).toBeVisible();
  await expect(page.getByText(mailText.text)).toHaveCount(0);
  if (direct) {
    await page.getByRole("button", { name: "Use full text" }).click();
    await expect(page.getByText(mailText.text)).toBeVisible();
    await page.getByRole("button", { name: "Use excerpt" }).click();
  }
  await share.click();
  if (direct) {
    await sending.promise;
    await page.clock.fastForward(601_000);
    sent.resolve();
  }
  await expect(page.getByText(direct ? /Sent to T3 Code/ : /Ready to collect/)).toBeVisible();
  await expect(page.getByText(items[0].excerpt)).toHaveCount(0);
  await expect(page.getByText(mailText.text)).toHaveCount(0);
  const load = { id, action: "preview", selected: ["first"] };
  const full = { id, action: "share", selected: [mailText.id] };
  expect(actions).toEqual([firstAction, { id, action: "search" }, load, load, full, { id, action: "share", selected: ["first"] }]);
  if (!direct) {
    await page.getByRole("button", { name: "Withdraw selection" }).click();
    await expect(page.getByText("Selection withdrawn.")).toBeVisible();
    expect(actions.at(-1)).toEqual({ id, action: "decline" });
  }
  expect(unexpected).toEqual([]);
});

test("shared files are claimed once by the matching import and wait for confirmation", async ({ page }) => {
  const unexpected = await mockApi(page);
  const inbox = apiResponses["/api/inbox/sources"];
  await page.route("**/api/inbox/sources", route => route.fulfill({ json: {
    ...inbox,
    sources: [
      { name: "history", parser: "google-timeline", patterns: ["Timeline.json"], enabled: true },
      { name: "disabled", parser: "bank", patterns: ["*"], enabled: false },
      { name: "everyday", parser: "bank", account: "Everyday", patterns: ["*.csv"], enabled: true },
      { name: "savings", parser: "bank", account: "Savings", patterns: ["*.csv"], enabled: true },
    ],
  } }));
  await page.goto("/sync");
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration("/share/"))?.active);
  const share = async (names: string[]) => {
    await page.evaluate(names => {
      const form = document.createElement("form");
      form.method = "POST";
      form.action = "/share/";
      form.enctype = "multipart/form-data";
      const input = document.createElement("input");
      input.type = "file";
      input.name = "files";
      input.multiple = true;
      const files = new DataTransfer();
      for (const name of names) files.items.add(new File(["sample"], name));
      input.files = files.files;
      form.append(input);
      document.body.append(form);
      form.submit();
    }, names);
  };

  await share(["Timeline.json"]);
  await expect(page.getByText("Timeline.json", { exact: true })).toBeVisible();
  await expect(page).toHaveURL("/sync?tab=share");
  await page.route("**/api/inbox/upload", route => route.fulfill({ json: { success: true, message: "File received" } }));
  const refresh = page.waitForResponse("**/api/inbox/sources");
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await refresh;
  await expect(page.getByText("File received")).toBeVisible();
  await expect(page.getByRole("button", { name: "Upload", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(/No shared files/)).toBeVisible();
  await share(["one.CSV", "two.pdf"]);
  await expect(page.getByRole("button", { name: /New bank account/ })).toBeVisible();
  await page.getByRole("button", { name: /Savings/ }).click();
  await expect(page.getByText("2 files selected")).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview statements" })).toBeVisible();
  await share(["other.json"]);
  await expect(page.getByRole("link", { name: "Add source" })).toBeVisible();
  await share([]);
  await expect(page.getByText(/No shared files/)).toBeVisible();
  expect(unexpected).toEqual([]);
});

test("a foreign form cannot supply a Timeline share", async ({ page }) => {
  await openApp(page, "/sync");
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration("/share/"))?.active);
  const action = new URL("/share/", page.url()).href;
  await page.route("https://other.example.com/", route => route.fulfill({
    contentType: "text/html",
    body: `<form method="post" enctype="multipart/form-data" action="${action}"><input type="file" name="files"><button>Send</button></form>`,
  }));
  await page.goto("https://other.example.com/");
  await page.locator("input").setInputFiles({ name: "history.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText(/Share refused/)).toBeVisible();
});

test("a delivery highlights one of several follows and stops only that row", async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.route("**/api/events/123", route => route.fulfill({ json: {
    event: { ...conversationEvents[0], id: 123, source: "discord", conversation_id: "study-group" },
  } }));
  await page.route("**/api/conversation?*", route => route.fulfill({ json: {
    ...apiResponses["/api/conversation"],
    events: conversationEvents.slice(0, 3).reverse().map(event => ({ ...event, type: "message:guild" })),
  } }));
  const rows = ["Exam planning", "Reading list"].map((title, i) => ({
    id: String(i), target: { project: { id: String(i), title: i ? "Library" : "Evening classes" }, chat: { id: String(i), title } },
    agent: !i, lastAccepted: "2025-01-15T09:30:00Z", problem: i ? "The T3 link expired." : null,
  }));
  await page.route("**/api/discord/subscription?*", async route => {
    const icon = new URL(route.request().url()).searchParams.get("iconFor");
    if (icon) return route.fulfill({ json: { icon: { kind: "emoji", emoji: icon === "0" ? "📚" : "📖" } } });
    if (route.request().method() === "DELETE") {
      expect(route.request().postDataJSON()).toEqual({ stop: "1" });
      rows.pop();
    }
    await route.fulfill({ json: { rows, direct: true } });
  });
  await page.goto("/event/123?panel=t3&follow=1");
  const section = page.getByRole("region", { name: "T3 Code" });
  await expect(section).toContainText("📚");
  await expect(section).toContainText("📖");
  const highlight = section.locator(".ring-2");
  await expect(highlight).toContainText("Reading list");
  await highlight.getByRole("button", { name: "Stop following" }).click();
  await expect(section).not.toContainText("Reading list");

  await expect(section).toContainText("Exam planning");
  expect(unexpected).toEqual([]);
});

test("a legacy filter link highlights one follow and waits for Stop", async ({ page }) => {
  const unexpected = await mockApi(page);
  await page.setViewportSize({ width: 360, height: 720 });
  const rows = Array.from({ length: 32 }, (_, i) => ({
    id: String(i), title: i === 31 ? "Messages with Alice" : "Events matching garden", filter: true, agent: true,
    target: { project: { id: "garden", title: "Garden" }, chat: { id: String(i % 2), title: i % 2 ? "Plans" : "Ideas" }, environmentId: "local" },
    lastAccepted: null, problem: null,
  }));
  const stopped: string[] = [];
  let shown: string | null = null;
  await page.route("**/api/coding/project-icons", route => route.fulfill({ json: { icons: {} } }));
  await page.route("**/api/integrations/t3/follows*", async route => {
    if (route.request().method() === "DELETE") {
      shown = await page.locator('[role="status"]').textContent();
      stopped.push(new URL(route.request().url()).searchParams.get("id") ?? "");
    }
    return route.fulfill({ json: rows.filter(row => !stopped.includes(row.id)) });
  });
  await page.goto("/settings/integrations/t3?follow=31");
  const target = page.locator("#follow-31");
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
  await expect(page.getByRole("heading", { name: "Garden / Plans" })).toHaveCount(1);
  expect(stopped).toEqual([]);
  await page.keyboard.press("Tab");
  await expect(target.getByRole("button")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toContainText("Stopped following");
  expect(stopped).toEqual(["31"]);
  await expect(page.getByRole("button", { name: /^Stop following/ })).toHaveCount(31);
  await expect(page.locator("#follow-29")).toBeFocused();
  await page.locator("#follow-1").getByRole("button").click();
  await expect(page.getByRole("button", { name: /^Stop following/ })).toHaveCount(30);
  expect(shown).toBe("Stopped following.");
  await expect(page.locator("#follow-3")).toBeFocused();
  await expect(page.locator("#follow-3")).toBeInViewport();
  await page.reload();
  await expect(page.getByText("This follow has already stopped.")).toBeVisible();
  expect(unexpected).toEqual([]);
});
