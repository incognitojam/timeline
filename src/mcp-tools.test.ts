import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "./db/sqlite";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getAppStateDb, initAppStateDb } from "./db/app-state";
import { createCursor } from "./db/events";
import { QUERY_TIMEOUT_MS, QueryTimeoutError, type QueryExecutor, wrapDatabase } from "./db/pool";
import { getDb, initDb, type TimelineEvent } from "./db/schema";
import { formatEvents, REPLY_CHAR_BUDGET, registerTools, resolveContact, type RegisterToolsOptions } from "./mcp-tools";
import { skipWithoutSqliteVec } from "./testing/sqlite-vec";

type ToolHandlerExtra = {
  sessionId?: string;
  requestId?: string | number;
};
type ToolHandler = (
  args: Record<string, unknown>,
  extra?: ToolHandlerExtra,
) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;

/**
 * Capture every tool handler that registerTools wires up, so the tests can
 * invoke them directly with the same code path the MCP transports use.
 */
function captureHandlers(
  database: Database,
  options: RegisterToolsOptions = {},
  queryExecutor: QueryExecutor = wrapDatabase(database),
): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();
  const fakeServer = {
    tool: (name: string, _description: string, _schema: unknown, _annotations: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  registerTools(fakeServer, queryExecutor, options);
  return handlers;
}

let db: Database;

function setup(): void {
  db = new Database(":memory:");
  initDb(db);
}

function teardown(): void {
  db.close();
}

function makeContact(displayName: string): number {
  const r = db.prepare("INSERT INTO contacts (display_name) VALUES (?)").run(displayName);
  return Number(r.lastInsertRowid);
}

function linkIdentity(platform: string, platformId: string, contactId: number, displayName?: string): void {
  db.prepare(`
    INSERT INTO identities (platform, platform_id, display_name, contact_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(platform, platform_id) DO UPDATE SET
      contact_id = excluded.contact_id,
      display_name = COALESCE(excluded.display_name, identities.display_name)
  `).run(platform, platformId, displayName ?? null, contactId);
}

function setIdentityEventCount(platform: string, platformId: string, eventCount: number): void {
  db.prepare("UPDATE identities SET event_count = ? WHERE platform = ? AND platform_id = ?")
    .run(eventCount, platform, platformId);
}

function makeEvent(partial: Partial<TimelineEvent> & Pick<TimelineEvent, "source" | "type">): TimelineEvent {
  return {
    id: 0,
    source: partial.source,
    source_id: null,
    source_account: partial.source_account ?? null,
    type: partial.type,
    timestamp: partial.timestamp ?? "2026-05-06T08:09:53.525Z",
    end_timestamp: null,
    duration_ms: partial.duration_ms ?? null,
    title: partial.title ?? null,
    content: partial.content ?? null,
    people: partial.people ?? null,
    tags: null,
    location_name: null,
    latitude: null,
    longitude: null,
    raw_data: partial.raw_data ?? null,
    import_batch: null,
  } as TimelineEvent;
}

function insertTranscriptEvent({
  content,
  conversationId,
  timestamp,
  people = JSON.stringify(["discord:alice"]),
}: {
  content: string;
  conversationId: string | null;
  timestamp: string;
  people?: string;
}): number {
  const result = db.prepare(`
    INSERT INTO events (
      source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "discord",
    `message-${content}`,
    "test",
    conversationId ? "message:dm" : "note",
    timestamp,
    "Alice and Bob",
    content,
    people,
    "{}",
    conversationId,
  );
  return Number(result.lastInsertRowid);
}

describe("formatEvents — Discord mention resolution", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("resolves linked Discord sender to <Name>", async () => {
    const alice = makeContact("Alice Example");
    linkIdentity("discord", "900000000000000001", alice);

    const events = [makeEvent({
      source: "discord",
      type: "message:guild",
      content: "Hello world",
      people: JSON.stringify(["discord:900000000000000001"]),
    })];

    const out = await formatEvents(wrapDatabase(db), events);
    expect(out).toContain("<Alice Example>");
    expect(out).not.toContain("<discord:900000000000000001>");
  });

  test("resolves <@id> mentions in Discord content to @Name", async () => {
    const alice = makeContact("Alice Example");
    const bob = makeContact("Bob Example");
    linkIdentity("discord", "900000000000000001", alice);
    linkIdentity("discord", "900000000000000002", bob);

    const events = [makeEvent({
      source: "discord",
      type: "message:guild",
      content: "Hello <@900000000000000002>, please review the example plan.",
      people: JSON.stringify(["discord:900000000000000001"]),
    })];

    const out = await formatEvents(wrapDatabase(db), events);
    expect(out).toContain("<Alice Example>");
    expect(out).toContain("@Bob Example");
    expect(out).not.toContain("<@900000000000000002>");
  });

  test("falls back to short id when mention is unresolved", async () => {
    const alice = makeContact("Alice Example");
    linkIdentity("discord", "900000000000000001", alice);

    const events = [makeEvent({
      source: "discord",
      type: "message:guild",
      content: "Pinging <@999888777666>",
      people: JSON.stringify(["discord:900000000000000001"]),
    })];

    const out = await formatEvents(wrapDatabase(db), events);
    expect(out).toContain("<Alice Example>");
    expect(out).toContain("@user:9998…");
  });

  test("leaves opaque sender prefix when sender has no contact link", async () => {
    const events = [makeEvent({
      source: "discord",
      type: "message:guild",
      content: "Hi",
      people: JSON.stringify(["discord:111111111111111111"]),
    })];

    const out = await formatEvents(wrapDatabase(db), events);
    expect(out).toContain("<discord:111111111111111111>");
  });

  test("leaves non-Discord content alone", async () => {
    const events = [makeEvent({
      source: "facebook",
      type: "message",
      content: "Plain message <@123> not a Discord mention",
      people: JSON.stringify(["facebook:name:Alice"]),
    })];

    const out = await formatEvents(wrapDatabase(db), events);
    expect(out).toContain("<@123>");
  });

  test("reads Components V2 text and resolves its mentions when stored content is empty", async () => {
    const bob = makeContact("Bob Example");
    linkIdentity("discord", "900000000000000002", bob);

    const out = await formatEvents(wrapDatabase(db), [makeEvent({
      source: "discord",
      type: "message:guild",
      content: "",
      people: JSON.stringify(["discord:900000000000000001"]),
      raw_data: JSON.stringify({
        components: [{ type: 17, components: [{ type: 10, content: "Ping <@900000000000000002>" }] }],
      }),
    })]);

    expect(out).toContain("Ping @Bob Example");
  });

  test("appends embed markers to message content", async () => {
    const events = [makeEvent({
      source: "discord",
      type: "message:guild",
      content: "https://example.com/post",
      people: JSON.stringify(["discord:111111111111111111"]),
      raw_data: JSON.stringify({
        embeds: [
          {
            type: "link",
            url: "https://example.com/post",
            title: "Example post",
            description: "A useful description",
          },
        ],
      }),
    })];

    const out = await formatEvents(wrapDatabase(db), events);
    expect(out).toContain(
      "https://example.com/post [embed: Example post — A useful description]",
    );
  });

  test("renders Discord call and sticker markers", async () => {
    const events = [
      makeEvent({
        source: "discord",
        type: "message:group:call",
        title: "General",
        source_account: "1",
        people: JSON.stringify(["discord:111111111111111111"]),
        raw_data: JSON.stringify({ call: { participants: ["1", "2"], ended_timestamp: "2026-05-06T08:13:05.525Z" } }),
      }),
      makeEvent({
        source: "discord",
        type: "message:dm:call",
        title: "Alex",
        source_account: "1",
        people: JSON.stringify(["discord:111111111111111111"]),
        raw_data: JSON.stringify({ call: { participants: ["2"], ended_timestamp: "2026-05-06T08:13:05.525Z" } }),
      }),
      makeEvent({
        source: "discord",
        type: "message:guild:sticker",
        content: "A sticker with text",
        people: JSON.stringify(["discord:111111111111111111"]),
        raw_data: JSON.stringify({
          sticker_items: [
            { id: "sticker-1", name: "Wave", format_type: 1 },
            { id: "sticker-2", format_type: 1 },
          ],
        }),
      }),
    ];

    const out = await formatEvents(wrapDatabase(db), events);

    expect(out).toContain("[call: 3m 12s]");
    expect(out).toContain("[missed call]");
    expect(out).toContain("A sticker with text [sticker: Wave] [sticker]");
  });

  test("returns 'No events found.' for empty input", async () => {
    const out = await formatEvents(wrapDatabase(db), []);
    expect(out).toBe("No events found.");
  });

  test("groups events under UTC days and shared source/type, keeping #<id> on every line", async () => {
    const events = [
      makeEvent({ source: "spotify", type: "listen:track", timestamp: "2026-05-06T08:09:53.525Z", title: "Track A", content: "Track A by Artist from Album" }),
      makeEvent({ source: "spotify", type: "listen:track", timestamp: "2026-05-06T23:30:00.000-08:00", title: "Track B" }),
      // The phone importer lists the other person first on a failed text.
      makeEvent({ source: "phone", type: "sms:failed", timestamp: "2026-05-07T08:00:00Z", title: "Alice", content: "Alice, on my way", people: JSON.stringify(["phone:+15550100", "phone:me"]) }),
    ];
    events[0].id = 42;
    events[1].id = 1337;
    events[2].id = 7;

    const out = await formatEvents(wrapDatabase(db), events);
    expect(out).toBe([
      "Times in UTC.",
      "## 2026-05-06",
      "[spotify/listen:track]",
      "08:09 #42 Track A by Artist from Album",
      "## 2026-05-07",
      "[spotify/listen:track]",
      "07:30 #1337 Track B",
      "[phone] Alice",
      "08:00 #7 sms:failed Alice, on my way",
    ].join("\n"));
  });
});

describe("bank accounts", () => {
  const BANK = "bank-mcp-test";
  const transaction = (time: string | null) => ({
    source: "bank", source_account: BANK, type: "transaction", timestamp: "2026-01-15T00:00:00Z", title: "-£3.20 - Coffee",
    raw_data: JSON.stringify({ row: {}, transaction: { time } }),
  });

  test("are named in replies and in the schema help, with a time only when the statement gave one", async () => {
    const app = getAppStateDb();
    const db = getDb();
    initDb(db);
    app.run("INSERT INTO inbox_sources (name, config) VALUES (?, ?)", [BANK, JSON.stringify({ type: "local", local: BANK, parser: "bank", account: BANK, accountName: "Savings" })]);
    db.run("INSERT INTO events (source, source_id, source_account, type, timestamp, title, raw_data) VALUES ('bank', 'x', ?, 'transaction', '2026-01-15T00:00:00Z', 'Coffee', '{}')", [BANK]);
    try {
      const out = await formatEvents(wrapDatabase(db), [makeEvent(transaction(null)), makeEvent(transaction("00:00:00"))]);
      expect(out.split("\n").slice(1)).toEqual(["## 2026-01-15", "[bank/transaction] Savings", "#0 -£3.20 - Coffee", "00:00 #0 -£3.20 - Coffee"]);
      const schema = await captureHandlers(db, { appStateDb: app }).get("get_schema")!({ source: "bank" });
      expect(schema.content[0]?.text).toContain(`Accounts (source_account = name): ${BANK} = Savings`);
    } finally {
      app.run("DELETE FROM inbox_sources WHERE name = ?", [BANK]);
      db.run("DELETE FROM events WHERE source = 'bank'");
      db.close();
    }
  });
});

describe("get_schema", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("shows sync coverage even when a source has no events", async () => {
    const result = await captureHandlers(db).get("get_schema")!({ source: "discord" });
    expect(result.content[0].text).toContain("discord-dms: unknown (no recorded success)");
  });

  test("retired and imported sources cannot be mistaken for stalled syncs", async () => {
    const app = new Database(":memory:");
    try {
      initAppStateDb(app);
      app.run("INSERT INTO sync_sources(source, enabled) VALUES ('steam-friends', 1)");
      app.run("INSERT INTO scheduler_state(source, interval_ms) VALUES ('steam-friends', 900000)");
      db.run(`INSERT INTO events(source,source_id,type,timestamp,raw_data) VALUES
        ('steam-friends','1','steam:session:friend','2026-01-02T00:00:00Z','{"example":"old"}'),
        ('pixel-recorder','2','recording:pixel','2026-01-03T00:00:00Z','{}')`);
      const schema = captureHandlers(db, { appStateDb: app }).get("get_schema")!;
      const overview = (await schema({})).content[0].text;
      expect(overview).toContain("steam-friends 1 2026-01-02 retired");
      expect(overview).toContain("pixel-recorder 1 2026-01-03 import");
      const retired = await schema({ source: "steam-friends", status_only: true });
      expect(retired.content[0].text).toContain("steam-friends: retired");
      expect(retired.content[0].text).not.toMatch(/enabled|example|Sample/);
      expect((await schema({ source: "steam-friends", type: "steam:session:friend" })).content[0].text).toContain("steam:session:friend 1");
      for (const source of ["pixel-recorder", "claude", "chatgpt", "google-calendar"]) {
        expect((await schema({ source, status_only: true })).content[0].text).toContain("imports, no scheduled sync");
      }
      for (const args of [{}, { source: "steam,claude" }, { source: "steam", type: "steam:session" }, { source: "unknown" }]) {
        expect((await schema({ ...args, status_only: true })).isError).toBe(true);
      }
    } finally { app.close(); }
  });

  test("compact status distinguishes the schedule from the last actual run", async () => {
    const app = new Database(":memory:");
    try {
      initAppStateDb(app);
      const schema = captureHandlers(db, { appStateDb: app }).get("get_schema")!;
      const status = async () => (await schema({ source: "steam", status_only: true })).content[0].text;
      expect(await status()).toContain("unconfigured");
      app.run("INSERT INTO sync_sources(source, enabled) VALUES ('steam', 1)");
      app.run("INSERT INTO scheduler_state(source, interval_ms) VALUES ('steam', 900000)");
      app.run(`INSERT INTO sync_log(source,finished_at,success) VALUES
        ('steam','2026-01-05 07:00:00',1), ('steam','2026-01-05 07:15:00',0)`);
      expect(await status()).toContain("steam: 2026-01-05 07:00:00; failed at 2026-01-05 07:15:00; enabled every 15m");
      app.run("UPDATE sync_sources SET enabled=0 WHERE source='steam'");
      expect(await status()).toContain("disabled");
      expect((await schema({ source: "codex", status_only: true })).content[0].text).toContain("local job unconfigured");
    } finally { app.close(); }
  });

  test("a cleared interval uses the job default even before the scheduler refreshes", async () => {
    const app = new Database(":memory:");
    try {
      initAppStateDb(app);
      app.run("INSERT INTO sync_sources(source, interval) VALUES ('jellyfin', '15m')");
      app.run("INSERT INTO scheduler_state(source, interval_ms) VALUES ('jellyfin', 900000)");
      const schema = captureHandlers(db, { appStateDb: app }).get("get_schema")!;
      const status = async () => (await schema({ source: "jellyfin", status_only: true })).content[0].text;
      expect(await status()).toContain("enabled every 15m");
      app.run("UPDATE sync_sources SET interval=NULL WHERE source='jellyfin'");
      expect(await status()).toContain("enabled every 1d");
    } finally { app.close(); }
  });

  test("documents the self contact column", async () => {
    const handlers = captureHandlers(db);
    const result = await handlers.get("get_schema")!({});

    expect(result.content[0].text).toContain("id, display_name, notes, hidden, date_of_birth, is_self");
  });
});

describe("MCP transcript export tools", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("exports a full conversation transcript", async () => {
    insertTranscriptEvent({
      conversationId: "conversation-1",
      timestamp: "2026-05-06T08:09:53.525Z",
      content: "Alice says hello with the complete untruncated message.",
    });
    insertTranscriptEvent({
      conversationId: "conversation-1",
      timestamp: "2026-05-06T08:10:53.525Z",
      content: "Bob replies with the complete conversation transcript.",
      people: JSON.stringify(["discord:bob"]),
    });

    const handlers = captureHandlers(db);
    expect(handlers.has("export_conversation")).toBe(true);

    const conversation = await handlers.get("export_conversation")!({
      conversation_id: "conversation-1",
      start_date: "2026-05-06T08:09:53.525Z",
      end_date: "2026-05-06T08:10:53.525Z",
    });
    expect(conversation.content[0].text).toContain("Times in UTC.");
    expect(conversation.content[0].text).toContain("Transcript tokens:");
    expect(conversation.content[0].text).toContain("Alice says hello with the complete untruncated message.");
    expect(conversation.content[0].text).toContain("Bob replies with the complete conversation transcript.");

  });

  test("an event-id export keeps to that event's source when another source shares the conversation id", async () => {
    const id = insertTranscriptEvent({ conversationId: "shared-1", timestamp: "2026-05-06T08:09:53.525Z", content: "from discord" });
    db.prepare(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
      VALUES ('phone', 'p1', 'me', 'sms:received', '2026-05-06T08:10:00.000Z', 'Alice', 'from phone', '["phone:+15550100"]', '{}', 'shared-1')
    `).run();

    const text = (await captureHandlers(db).get("export_conversation")!({ event_id: id })).content[0].text;
    expect(text).toContain("from discord");
    expect(text).not.toContain("from phone");
  });

  function insertWindowEvents(conversationId: string): number[] {
    return Array.from({ length: 7 }, (_, index) => insertTranscriptEvent({
      conversationId,
      timestamp: `2026-05-06T08:0${index}:00.000Z`,
      content: `Message ${index + 1}.`,
    }));
  }

  test("centers an event-id transcript window around a middle event", async () => {
    const eventIds = insertWindowEvents("conversation-middle");
    const handlers = captureHandlers(db);
    const result = await handlers.get("export_conversation")!({ event_id: eventIds[3], limit: 3 });
    const text = result.content[0].text;

    expect(text).toContain(`Showing 3 of 7 events around event #${eventIds[3]}.`);
    expect(text).not.toContain("Message 2.");
    expect(text).toContain("Message 3.");
    expect(text).toContain("Message 4.");
    expect(text).toContain("Message 5.");
    expect(text).not.toContain("Message 6.");
    expect(text.indexOf("Message 3.")).toBeLessThan(text.indexOf("Message 4."));
    expect(text.indexOf("Message 4.")).toBeLessThan(text.indexOf("Message 5."));
  });

  test("extends an event-id transcript window forward near the start", async () => {
    const eventIds = insertWindowEvents("conversation-start");
    const handlers = captureHandlers(db);
    const result = await handlers.get("export_conversation")!({ event_id: eventIds[0], limit: 4 });
    const text = result.content[0].text;

    expect(text).toContain(`Showing 4 of 7 events around event #${eventIds[0]}.`);
    expect(text).toContain("Message 1.");
    expect(text).toContain("Message 4.");
    expect(text).not.toContain("Message 5.");
  });

  test("uses the newest tail for an event-id transcript window near the end", async () => {
    const eventIds = insertWindowEvents("conversation-end");
    const handlers = captureHandlers(db);
    const result = await handlers.get("export_conversation")!({ event_id: eventIds[6], limit: 4 });
    const text = result.content[0].text;

    expect(text).toContain(`Showing 4 of 7 events around event #${eventIds[6]}.`);
    expect(text).not.toContain("Message 3.");
    expect(text).toContain("Message 4.");
    expect(text).toContain("Message 7.");
  });

  test("lets explicit dates override event-id transcript centering", async () => {
    const eventIds = insertWindowEvents("conversation-date-bounds");
    const handlers = captureHandlers(db);
    const result = await handlers.get("export_conversation")!({
      event_id: eventIds[2],
      limit: 4,
      start_date: "2026-05-06T08:04:00.000Z",
      end_date: "2026-05-06T08:05:00.000Z",
    });
    const text = result.content[0].text;

    expect(text).not.toContain("around event");
    expect(text).not.toContain("Message 3.");
    expect(text).toContain("Message 5.");
    expect(text).toContain("Message 6.");
  });

  test("reports the newest transcript slice when the limit is hit", async () => {
    insertTranscriptEvent({
      conversationId: "conversation-3",
      timestamp: "2026-05-06T08:00:00.000Z",
      content: "Oldest message.",
    });
    insertTranscriptEvent({
      conversationId: "conversation-3",
      timestamp: "2026-05-06T08:01:00.000Z",
      content: "Middle message.",
    });
    insertTranscriptEvent({
      conversationId: "conversation-3",
      timestamp: "2026-05-06T08:02:00.000Z",
      content: "Newest message.",
    });

    const handlers = captureHandlers(db);
    const result = await handlers.get("export_conversation")!({ conversation_id: "conversation-3", limit: 2 });

    expect(result.content[0].text).toMatch(/Showing the newest 2 of 3 events\. Next page: earlier events: the same arguments with cursor: "2026-05-06T08:01:00\.000Z_\d+"\./);
    expect(result.content[0].text).not.toContain("Oldest message.");
    expect(result.content[0].text).toContain("Middle message.");
    expect(result.content[0].text).toContain("Newest message.");
    expect(result.content[0].text.indexOf("Middle message.")).toBeLessThan(result.content[0].text.indexOf("Newest message."));
  });

  test("a transcript too long for one reply keeps the newest messages and ends saying how to read earlier ones", async () => {
    for (let minute = 0; minute < 60; minute++) {
      insertTranscriptEvent({
        conversationId: "long-chat",
        timestamp: `2026-05-06T08:${String(minute).padStart(2, "0")}:00.000Z`,
        content: `Message ${minute}: ${"word ".repeat(200)}`,
      });
    }

    const result = await captureHandlers(db).get("export_conversation")!({ conversation_id: "long-chat" });
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(REPLY_CHAR_BUDGET);
    expect(text).toContain("Message 59:");
    expect(text).not.toContain("Message 0:");
    expect(text).toMatch(/Showing the newest \d+ of 60 events\. Next page: earlier events: the same arguments with cursor: "[^"]+"\.$/);
  });

  test("following the cursor reads every message once, through messages that share a timestamp", async () => {
    for (const content of ["First.", "Second.", "Third."]) {
      insertTranscriptEvent({ conversationId: "ties", timestamp: "2026-05-06T08:00:00.000Z", content });
    }
    const handlers = captureHandlers(db);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const text = (await handlers.get("export_conversation")!({ conversation_id: "ties", limit: 1, cursor })).content[0].text;
      seen.push(...["First.", "Second.", "Third."].filter((m) => text.includes(m)));
      cursor = text.match(/cursor: "([^"]+)"/)?.[1];
      if (!cursor) break;
    }
    expect(seen).toEqual(["Third.", "Second.", "First."]);
  });

  /** Every Step number a walk of export_conversation's pointers shows, in order, from `args`. */
  async function walkExport(args: Record<string, unknown>, pointer: "later ones" | "earlier events") {
    const handlers = captureHandlers(db);
    const pattern = new RegExp(`${pointer}: the same arguments with cursor: "([^"]+)"`);
    const pages: number[][] = [];
    let cursor = args.cursor as string | undefined;
    for (let page = 0; page < 30; page++) {
      const text = (await handlers.get("export_conversation")!({ ...args, cursor })).content[0].text;
      expect(text.length).toBeLessThanOrEqual(REPLY_CHAR_BUDGET);
      pages.push([...text.matchAll(/Step (\d+)\./g)].map((m) => Number(m[1])));
      cursor = text.match(pattern)?.[1];
      if (!cursor) return pages;
    }
    throw new Error("did not reach the end");
  }

  const insertSteps = (count: number, padding = "") => Array.from({ length: count }, (_, minute) => insertTranscriptEvent({
    conversationId: "steps",
    timestamp: `2026-05-06T08:${String(minute).padStart(2, "0")}:00.000Z`,
    content: `Step ${minute}.${padding}`,
  }));

  test("a centered window's later and earlier events read on without a gap or repeat, and stop at the ends", async () => {
    const ids = insertSteps(20);
    expect(await walkExport({ event_id: ids[10], limit: 5 }, "later ones")).toEqual([[8, 9, 10, 11, 12], [13, 14, 15, 16, 17], [18, 19]]);
    expect(await walkExport({ event_id: ids[10], limit: 5 }, "earlier events")).toEqual([[8, 9, 10, 11, 12], [3, 4, 5, 6, 7], [0, 1, 2]]);
    // At either end there is nothing to offer on that side.
    expect(await walkExport({ event_id: ids[0], limit: 5 }, "earlier events")).toEqual([[0, 1, 2, 3, 4]]);
    expect(await walkExport({ event_id: ids[19], limit: 5 }, "later ones")).toEqual([[15, 16, 17, 18, 19]]);
    expect(await walkExport({ event_id: ids[3], limit: 1 }, "later ones")).toEqual([[3], [4], [5], [6], [7], [8], [9], [10], [11], [12], [13], [14], [15], [16], [17], [18], [19]]);
    // A conversation shorter than one window is shown whole, with no pointers.
    db.query("DELETE FROM events WHERE conversation_id = 'steps' AND id > ?").run(ids[2]);
    const short = (await captureHandlers(db).get("export_conversation")!({ event_id: ids[1], limit: 5 })).content[0].text;
    expect(short).not.toContain("Next page");
  });

  test("when the size budget, not limit, ends each page, the later events still come once each", async () => {
    // Each message alone takes most of a reply, so every page holds one.
    const ids = insertSteps(12, ` ${"word ".repeat(5_000)}`);
    const pages = await walkExport({ event_id: ids[0], limit: 5 }, "later ones");
    expect(pages.flat()).toEqual([...Array(12).keys()]);
  });

  test("messages with no timestamp are paged to like dated ones", async () => {
    const insert = db.prepare(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
      VALUES ('discord', ?, 'test', 'message:dm', ?, 'Alice and Bob', ?, '["discord:alice"]', '{}', 'steps')
    `);
    const undated = Number(insert.run("undated", null, "Step 0.").lastInsertRowid);
    const dated = Number(insert.run("dated", "2026-05-06T08:00:00.000Z", "Step 1.").lastInsertRowid);
    expect(await walkExport({ event_id: undated, limit: 1 }, "later ones")).toEqual([[0], [1]]);
    expect(await walkExport({ event_id: dated, limit: 1 }, "earlier events")).toEqual([[1], [0]]);
    // By conversation id alone, from the newest back and from the undated one forward.
    expect(await walkExport({ conversation_id: "steps", limit: 1 }, "earlier events")).toEqual([[1], [0]]);
    const fromUndated = `after:${createCursor({ timestamp: null, id: undated }, { allowNullTimestamp: true })}`;
    expect(await walkExport({ conversation_id: "steps", limit: 1, cursor: fromUndated }, "later ones")).toEqual([[1]]);
  });

  test("a later page keeps to the date bounds, says how to read back from the end, and refuses a cursor that does not parse", async () => {
    const ids = Array.from({ length: 4 }, (_, day) => insertTranscriptEvent({
      conversationId: "steps", timestamp: `2026-05-0${day + 1}T08:00:00.000Z`, content: `Step ${day}.`,
    }));
    const handlers = captureHandlers(db);
    const dayOne = `after:2026-05-01T08:00:00.000Z_${ids[0]}`;
    const bounded = (await handlers.get("export_conversation")!({ conversation_id: "steps", start_date: "2026-05-02", limit: 1, cursor: dayOne })).content[0].text;
    expect(bounded).toContain("Step 1.");
    expect(bounded).not.toContain("earlier events");
    expect(await walkExport({ conversation_id: "steps", start_date: "2026-05-02", limit: 1, cursor: dayOne }, "later ones")).toEqual([[1], [2], [3]]);

    const last = (await handlers.get("export_conversation")!({ conversation_id: "steps", limit: 1, cursor: `after:2026-05-03T08:00:00.000Z_${ids[2]}` })).content[0].text;
    expect(last).toContain("Step 3.");
    expect(last).toMatch(/Showing the oldest 1 of 1 later events\. Next page: earlier events: the same arguments with cursor: "[^"]+"\./);
    expect(last).not.toContain("later ones");

    for (const cursor of ["after:", "after:garbage_1", "garbage_1"]) {
      expect((await handlers.get("export_conversation")!({ conversation_id: "steps", cursor })).isError).toBe(true);
    }
  });

  test("every query finds the conversation in its index, never by reading a whole source or sorting", async () => {
    // Half the messages have no timestamp, which SQLite plans differently.
    for (let minute = 0; minute < 24; minute++) {
      db.prepare(`
        INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
        VALUES (?, ?, ?, 'message:dm', ?, 'Bob', ?, '[]', '{}', '+15550100')
      `).run(minute % 2 ? "phone" : "whatsapp", `m${minute}`, minute % 3 ? "alice" : "alice-work", minute < 12 ? null : `2026-05-06T08:${String(minute).padStart(2, "0")}:00.000Z`, `Step ${minute}.`);
    }
    const queries = new Map<string, unknown[]>();
    const real = wrapDatabase(db);
    const recorded: QueryExecutor = {
      query: (sql, ...params) => { queries.set(sql, params); return real.query(sql, ...params); },
      get: (sql, ...params) => { queries.set(sql, params); return real.get(sql, ...params); },
    };
    const run = captureHandlers(db, {}, recorded).get("export_conversation")!;
    const cursors = ["2026-05-06T08:17:00.000Z_18", "__null_10"];
    for (const which of [{ event_id: 18 }, { event_id: 10 }, { conversation_id: "+15550100" }]) {
      for (const args of [{}, ...cursors.flatMap((cursor) => [{ cursor }, { cursor: `after:${cursor}` }]), { start_date: "2026-05-06", end_date: "2026-05-06" }, { start_date: "2026-05-06", cursor: `after:${cursors[0]}` }]) {
        const result = await run({ ...which, ...args, limit: 2 });
        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toContain("Events: 2\n");
      }
    }
    expect((await run({ conversation_id: "nobody" })).content[0].text).toContain("No events found.");

    const steps = [...queries].flatMap(([sql, params]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as string[])) as { detail: string }[]).map(({ detail }) => ({ sql, detail })));
    const reads = steps.filter(({ detail }) => /^(SCAN|SEARCH) events\b/.test(detail));
    expect(reads.length).toBeGreaterThan(20);
    for (const { sql, detail } of reads) {
      if (/USING INTEGER PRIMARY KEY/.test(detail)) continue;
      expect(detail).toMatch(/^SEARCH events (EXISTS )?USING (COVERING )?INDEX idx_events_conversation_id/);
      // Only the lookup's steps from one source or account to the next seek without the conversation.
      if (sql.startsWith("WITH RECURSIVE") && /idx_events_conversation_id( \(source>\?\)| \(source=\? AND source_account>\?\))?$/.test(detail)) continue;
      expect(detail).toContain("(source=? AND source_account=? AND conversation_id=?");
      if (sql.includes("timestamp >= ?")) expect(detail).toContain("conversation_id=? AND timestamp>?");
    }
    // One lower bound each: given two, SQLite may start from the earlier one.
    for (const sql of queries.keys()) {
      for (const one of sql.split(" UNION ALL ")) expect(one.split("timestamp >= ?").length).toBeLessThanOrEqual(2);
    }
    expect(steps.filter(({ sql, detail }) => / FROM events INDEXED BY /.test(sql) && detail.includes("TEMP B-TREE"))).toEqual([]);
  });

  test("requires exactly one conversation selector", async () => {
    const handlers = captureHandlers(db);
    const result = await handlers.get("export_conversation")!({
      conversation_id: "conversation-4",
      event_id: 1,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("exactly one of conversation_id or event_id");
  });
});

describe("MCP tool handler — run_sql timeout", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("explains database query timeouts", async () => {
    const timeoutExecutor: QueryExecutor = {
      query<T>() {
        return Promise.reject(new QueryTimeoutError(QUERY_TIMEOUT_MS)) as Promise<T[]>;
      },
      get<T>() {
        return Promise.resolve(null) as Promise<T | null>;
      },
    };
    const handlers = captureHandlers(db, {}, timeoutExecutor);

    const result = await handlers.get("run_sql")!({ sql: "SELECT id FROM events" });

    // The contract is that a timeout takes the dedicated branch rather than the
    // generic `Error: <message>` path, so the caller can tell the database gave
    // up from a dead connection. Assert that shape, not the exact copy.
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text.startsWith(`Error: Database query timeout after ${QUERY_TIMEOUT_MS}ms\n`)).toBe(true);
    expect(text).toContain("do not retry it unchanged");
    expect(text).toContain("\nTips:\n");
  });

  test("keeps ordinary SQL errors unchanged", async () => {
    const handlers = captureHandlers(db);

    const result = await handlers.get("run_sql")!({ sql: "SELECT * FROM missing_events" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error: no such table: missing_events");
  });
});

describe("resolveContact — identity-aware fallback", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("resolves a bare Discord snowflake to its linked contact", async () => {
    const bob = makeContact("Bob Example");
    linkIdentity("discord", "900000000000000002", bob);

    const result = await resolveContact(wrapDatabase(db), "900000000000000002");
    if (result.error) throw new Error(`expected success, got error: ${result.error[0].text}`);
    expect(result.contact.id).toBe(bob);
    expect(result.contact.display_name).toBe("Bob Example");
  });

  test("resolves an explicit platform:id input", async () => {
    const bob = makeContact("Bob Example");
    linkIdentity("discord", "900000000000000002", bob);

    const result = await resolveContact(wrapDatabase(db), "discord:900000000000000002");
    if (result.error) throw new Error(`expected success, got error: ${result.error[0].text}`);
    expect(result.contact.id).toBe(bob);
  });

  test("returns not-found when the snowflake exists but isn't linked", async () => {
    db.prepare(`INSERT INTO identities (platform, platform_id, display_name) VALUES (?, ?, ?)`)
      .run("discord", "100200300", "Unknown");

    const result = await resolveContact(wrapDatabase(db), "100200300");
    if (!result.error) throw new Error("expected error");
    expect(result.error[0].text).toContain("not found");
  });

  test("returns ambiguity error when bare id matches multiple contacts", async () => {
    const alice = makeContact("Alice");
    const bob = makeContact("Bob");
    linkIdentity("discord", "shared-id-123", alice);
    linkIdentity("steam", "shared-id-123", bob);

    const result = await resolveContact(wrapDatabase(db), "shared-id-123");
    if (!result.error) throw new Error("expected error");
    expect(result.error[0].text).toContain("multiple contacts");
    expect(result.error[0].text).toContain("Alice");
    expect(result.error[0].text).toContain("Bob");
  });

  test("name search still wins when present", async () => {
    const alice = makeContact("Alice");
    linkIdentity("discord", "111", alice);

    const result = await resolveContact(wrapDatabase(db), "Alice");
    if (result.error) throw new Error(`expected success, got error: ${result.error[0].text}`);
    expect(result.contact.id).toBe(alice);
  });
});

/**
 * Regression tests for the workflow described in the original MCP feedback:
 * given a Discord snowflake pulled out of a `<@id>` mention, the agent should
 * be able to identify the tagged user via list_contacts or get_contact_info
 * without falling back to run_sql.
 */
describe("MCP tool handlers — identity-aware contact lookup workflow", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("list_contacts returns the linked contact when search is a Discord snowflake", async () => {
    const bob = makeContact("Bob Example");
    linkIdentity("discord", "900000000000000002", bob, "bob_user");

    const handlers = captureHandlers(db);
    const result = await handlers.get("list_contacts")!({ search: "900000000000000002" });

    expect(result.content[0].text).toContain("Bob Example");
    expect(result.content[0].text).toContain("1 platform · 0 active identities · 0 events");
    expect(result.content[0].text).not.toContain("undefined aliases");
    expect(result.content[0].text).not.toContain("No contacts found");
  });

  test("list_contacts counts platforms and active identities instead of raw identity rows", async () => {
    const carol = makeContact("Carol Example");
    linkIdentity("discord", "900000000000000003", carol, "Carol");
    linkIdentity("discord", "900000000000000004", carol, "Carol Alternate");
    linkIdentity("monzo", "tx-alice", carol, "Carol Example");
    linkIdentity("monzo", "tx-bob", carol, "EXAMPLE C");
    setIdentityEventCount("discord", "900000000000000003", 3);
    setIdentityEventCount("monzo", "tx-alice", 4);

    const handlers = captureHandlers(db);
    const result = await handlers.get("list_contacts")!({ search: "Carol" });

    expect(result.content[0].text).toContain("Carol Example");
    expect(result.content[0].text).toContain("2 platforms · 2 active identities · 7 events");
    expect(result.content[0].text).not.toContain("4 identities");
  });

  test("list_contacts says no match when the snowflake is unknown", async () => {
    const handlers = captureHandlers(db);
    const result = await handlers.get("list_contacts")!({ search: "999999999999999999" });
    expect(result.content[0].text).toBe("No contacts found.");
  });

  test("list_contacts prefers a name match over the identity fallback", async () => {
    makeContact("Alice");
    // The identity fallback treats the search as a bare platform id, which
    // would resolve to this other contact.
    linkIdentity("discord", "Alice", makeContact("Zed Example"));

    const handlers = captureHandlers(db);
    const result = await handlers.get("list_contacts")!({ search: "Alice" });
    expect(result.content[0].text).toContain("Alice");
    expect(result.content[0].text).not.toContain("Zed Example");
  });

  test("get_contact_info resolves a Discord snowflake in one call", async () => {
    const bob = makeContact("Bob Example");
    linkIdentity("discord", "900000000000000002", bob, "bob_user");

    const handlers = captureHandlers(db);
    const result = await handlers.get("get_contact_info")!({ contact: "900000000000000002" });

    expect(result.content[0].text).toContain("Bob Example");
    expect(result.content[0].text).toContain("discord");
  });

  test("semantic_search returns a setup message when embeddings are not configured", async () => {
    // No embeddings option: the handler must short-circuit before it tries to
    // open embeddings.db / reach an embedding endpoint.
    const handlers = captureHandlers(db);
    const handler = handlers.get("semantic_search");
    expect(handler).toBeDefined();
    const result = await handler!({ query: "anything" });
    expect(result.content[0].text).toContain("not configured");
    expect(result.content[0].text).toContain("[embeddings]");
  });

  // Bun only allows Database.setCustomSQLite() before the first opened
  // database, so isolate the sqlite-vec success case in a fresh process.
  test.skipIf(skipWithoutSqliteVec)("semantic_search returns formatted events from a seeded embeddings index", async () => {
    const script = String.raw`
      import { Database } from "./src/db/sqlite.ts";
      import { mkdtempSync, rmSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { DbPool, wrapDatabase } from "./src/db/pool.ts";
      import { initDb } from "./src/db/schema.ts";
      import { invalidateHiddenClauseCaches } from "./src/db/queries.ts";
      import { contentHash, EVENT_LEAN_PROFILE } from "./src/embeddings/content.ts";
      import {
        ensureContentProfile,
        ensureModelProfile,
        getEmbeddingsDb,
        initEmbeddingsDb,
        insertVector,
        upsertDocument,
      } from "./src/embeddings/db.ts";
      import { configureBunSqliteForSqliteVec } from "./src/embeddings/sqlite-vec.ts";
      import { registerTools } from "./src/mcp-tools.ts";

      const dir = mkdtempSync(join(tmpdir(), "timeline-mcp-semantic-"));
      const embeddingsDbPath = join(dir, "embeddings.db");
      const server = Bun.serve({
        port: 0,
        fetch: async request => {
          const body = await request.json();
          if (body.model !== "test-model") throw new Error("unexpected model");
          if (body.input[0] !== "query: coffee") throw new Error("unexpected input " + JSON.stringify(body.input));
          return Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] });
        },
      });

      try {
        process.env.TIMELINE_EMBEDDINGS_DB_PATH = embeddingsDbPath;
        configureBunSqliteForSqliteVec();

        const timelineDb = new Database(":memory:");
        const embeddingsDb = getEmbeddingsDb(embeddingsDbPath);
        try {
          initDb(timelineDb);
          initEmbeddingsDb(embeddingsDb);

          const legacyThumbsUp = String.fromCodePoint(0xFEB97);
          const unicodeThumbsUp = String.fromCodePoint(0x1F44D);
          timelineDb.prepare(
            "INSERT INTO events (id, source, source_id, source_account, type, timestamp, title, content, raw_data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
          ).run(
            42,
            "facebook",
            "semantic-42",
            null,
            "post",
            "2026-05-06T08:09:53.525Z",
            "Cafe " + legacyThumbsUp,
            "Coffee planning " + legacyThumbsUp,
            "{}",
          );

          const contentProfile = ensureContentProfile(embeddingsDb, EVENT_LEAN_PROFILE);
          const modelProfile = ensureModelProfile(embeddingsDb, {
            name: "test-model:3",
            provider: "openai-compatible",
            endpoint: server.url + "v1/embeddings",
            model: "test-model",
            dimensions: 3,
            api_key_env: null,
            document_prefix: "",
          });
          const document = upsertDocument(embeddingsDb, {
            sourceKind: "event",
            sourceKey: "42",
            title: "Cafe",
            snippet: "Coffee planning",
            startTimestamp: "2026-05-06T08:09:53.525Z",
            endTimestamp: null,
            contentProfileId: contentProfile.id,
            contentProfileVersion: contentProfile.version,
            renderedContent: "Coffee planning",
            contentHash: contentHash("Coffee planning"),
            eventIds: [42],
          });
          insertVector(embeddingsDb, document.id, modelProfile.id, [1, 0, 0]);

          const handlers = new Map();
          const fakeServer = {
            tool: (name, _description, _schema, _annotations, handler) => handlers.set(name, handler),
          };
          // The service's path: vector search on its own pool worker.
          const vectorPool = await DbPool.create(embeddingsDbPath, { workers: 1, vectorSearch: true });
          registerTools(fakeServer, wrapDatabase(timelineDb), {
            semanticSearch: {
              config: { base_url: server.url + "v1", model: "test-model", dimensions: 3, query_prefix: "query: " },
              embeddingsDb: async () => vectorPool,
            },
          });
          const result = await handlers.get("semantic_search")({ query: "coffee", limit: 1, full_content: false });
          const grouped = await handlers.get("semantic_search")({ query: "coffee", limit: 1, group_by_conversation: true });
          // With its only hit filed under a hidden contact, the reply reads as an empty index.
          const hana = timelineDb.prepare("INSERT INTO contacts (display_name, hidden) VALUES ('Hana Hidden', 1)").run().lastInsertRowid;
          timelineDb.prepare("INSERT INTO identities (platform, platform_id, display_name, contact_id) VALUES ('facebook', 'hana', 'Hana Hidden', ?)").run(hana);
          timelineDb.prepare("INSERT INTO event_people (event_id, person, source, timestamp, is_sender) VALUES (42, 'facebook:hana', 'facebook', '2026-05-06T08:09:53.525Z', 1)").run();
          invalidateHiddenClauseCaches();
          const hiddenOnly = await handlers.get("semantic_search")({ query: "coffee", limit: 1 });
          await vectorPool.closeAndWait();
          if (!hiddenOnly.content[0].text.startsWith('No events found near "coffee". The index may be empty')) throw new Error(hiddenOnly.content[0].text);
          if (!grouped.content[0].text.includes("[facebook/post] 1 hit, 2026-05-06, closest #42")) throw new Error(grouped.content[0].text);
          const text = result.content[0].text;
          if (!text.includes("1 event(s) most similar")) throw new Error(text);
          if (!text.includes("[facebook/post]") || !/ #42 /.test(text)) throw new Error(text);
          if (!text.includes(unicodeThumbsUp)) throw new Error(text);
          if (text.includes(legacyThumbsUp)) throw new Error(text);
          console.log("semantic_search success path ok");
        } finally {
          timelineDb.close();
          embeddingsDb.close();
        }
      } finally {
        server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    `;

    const proc = Bun.spawn([process.execPath, "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });

    await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();

    if (proc.exitCode !== 0) {
      throw new Error(`semantic_search child test failed with ${proc.exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    }
    expect(stderr).toBe("");
    expect(stdout).toContain("semantic_search success path ok");
  });

  test("query_events resolves Discord <@id> mentions inline (full agent workflow)", async () => {
    const alice = makeContact("Alice Example");
    const bob = makeContact("Bob Example");
    linkIdentity("discord", "900000000000000001", alice);
    linkIdentity("discord", "900000000000000002", bob);

    db.prepare(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "discord",
      "msg-1",
      "test-account",
      "message:guild",
      "2026-05-06T08:09:53.525Z",
      "#shopping",
      "Hello <@900000000000000002>, please review the example plan.",
      JSON.stringify(["discord:900000000000000001"]),
      "{}",
      "shopping-channel",
    );

    const handlers = captureHandlers(db);
    const result = await handlers.get("query_events")!({ contact: "Alice Example", limit: 10 });

    const text = result.content[0].text;
    expect(text).toContain("<Alice Example>");
    expect(text).toContain("@Bob Example");
    // The raw snowflake mention should not survive into the rendered output.
    expect(text).not.toContain("<@900000000000000002>");
  });
});

function insertEvent(partial: {
  source: string;
  type: string;
  timestamp: string;
  title?: string;
  content?: string;
  people?: string[];
}): number {
  const r = db.prepare(`
    INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)
  `).run(
    partial.source,
    `msg-${Math.random().toString(36).slice(2)}`,
    "test-account",
    partial.type,
    partial.timestamp,
    partial.title ?? null,
    partial.content ?? null,
    partial.people ? JSON.stringify(partial.people) : null,
    `${partial.source}:${partial.title ?? partial.type}`,
  );
  return Number(r.lastInsertRowid);
}

/**
 * Regression tests for a previously observed MCP session where
 * query_events(query, date) returned events from other days: the text-search
 * and contact branches dropped `date` instead of narrowing to that day.
 */
describe("query_events — date filter with query/contact", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("query + date only returns events from that day", async () => {
    insertEvent({ source: "discord", type: "message:guild", timestamp: "2026-07-01T10:00:00.000Z", content: "board games banter" });
    insertEvent({ source: "discord", type: "message:guild", timestamp: "2026-07-03T10:00:00.000Z", content: "board games night" });

    const handlers = captureHandlers(db);
    const result = await handlers.get("query_events")!({ query: "games", date: "2026-07-03" });

    const text = result.content[0].text;
    expect(text).toContain("2026-07-03");
    expect(text).not.toContain("2026-07-01");
  });

  test("contact + date only returns events from that day", async () => {
    const alice = makeContact("Alice");
    linkIdentity("discord", "111", alice);
    insertEvent({ source: "discord", type: "message:dm", timestamp: "2026-07-01T10:00:00.000Z", content: "hello from tuesday", people: ["discord:111"] });
    insertEvent({ source: "discord", type: "message:dm", timestamp: "2026-07-03T10:00:00.000Z", content: "hello from thursday", people: ["discord:111"] });

    const handlers = captureHandlers(db);
    const result = await handlers.get("query_events")!({ contact: "Alice", date: "2026-07-03" });

    const text = result.content[0].text;
    expect(text).toContain("hello from thursday");
    expect(text).not.toContain("hello from tuesday");
  });

  test("contact + query applies text search before the result limit", async () => {
    const alice = makeContact("Alice");
    linkIdentity("discord", "111", alice);
    insertEvent({
      source: "discord",
      type: "message:dm",
      timestamp: "2026-07-01T10:00:00.000Z",
      content: "contactsearchneedle",
      people: ["discord:111"],
    });
    insertEvent({
      source: "discord",
      type: "message:dm",
      timestamp: "2026-07-03T10:00:00.000Z",
      content: "unrelated newer event",
      people: ["discord:111"],
    });

    const handlers = captureHandlers(db);
    const result = await handlers.get("query_events")!({
      contact: "Alice",
      query: "contactsearchneedle",
      limit: 1,
    });

    const text = result.content[0].text;
    expect(text).toContain("contactsearchneedle");
    expect(text).not.toContain("unrelated newer event");
  });
});

describe("query_events — cut-off notice", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("says how many matched and pages on with the cursor it gives", async () => {
    const alice = makeContact("Alice");
    linkIdentity("discord", "111", alice);
    for (const day of ["01", "02", "03"]) {
      insertEvent({ source: "discord", type: "message:dm", timestamp: `2026-07-${day}T10:00:00.000Z`, content: `hello on the ${day}`, people: ["discord:111"] });
    }
    const handlers = captureHandlers(db);
    const args = { contact: "Alice", start_date: "2026-07-01", end_date: "2026-07-31", limit: 2 };

    const first = (await handlers.get("query_events")!(args)).content[0].text;
    expect(first).toContain("Showing 2 of 3 events, oldest first. Next page: the same arguments with cursor:");
    expect(first).toContain("hello on the 02");
    const cursor = first.match(/cursor: "([^"]+)"/)?.[1];

    const second = (await handlers.get("query_events")!({ ...args, cursor })).content[0].text;
    expect(second).toContain("Showing 1 of 3 events, oldest first; this is the last page.");
    expect(second).not.toContain("Next page");
    expect(second).toContain("hello on the 03");
    expect(second).not.toContain("hello on the 02");
  });
});

describe("query_events — reply size", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("a page too long for one reply ends at the budget with the next page's cursor", async () => {
    for (let minute = 0; minute < 60; minute++) {
      insertEvent({ source: "manual", type: "note", timestamp: `2026-07-01T10:${String(minute).padStart(2, "0")}:00.000Z`, content: `note ${minute} ${"word ".repeat(200)}` });
    }
    const handlers = captureHandlers(db);
    const args = { source: "manual", full_content: true };

    const first = (await handlers.get("query_events")!(args)).content[0].text;
    expect(first.length).toBeLessThanOrEqual(REPLY_CHAR_BUDGET);
    const last = first.trimEnd().split("\n").at(-1) ?? "";
    expect(last).toMatch(/^Showing \d+ events, newest first\. Next page: the same arguments with cursor: "[^"]+"\.$/);
    const shown = Number(last.match(/Showing (\d+)/)?.[1]);
    expect(shown).toBeLessThan(50);

    const cursor = last.match(/cursor: "([^"]+)"/)?.[1];
    const second = (await handlers.get("query_events")!({ ...args, cursor })).content[0].text;
    const ids = (text: string) => [...text.matchAll(/ #(\d+) /g)].map((m) => m[1]);
    expect(ids(first)).toHaveLength(shown);
    expect(ids(second).some((id) => ids(first).includes(id))).toBe(false);
  });

  test("a row too long for one reply is cut, and the reply still ends saying how to read on", async () => {
    const result = await captureHandlers(db).get("run_sql")!({ sql: "SELECT printf('%045000d', 1) AS v UNION ALL SELECT 'next'" });
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(REPLY_CHAR_BUDGET);
    expect(text).toContain("[Reply cut at 40,000 characters; ask for less.]");
    expect(text.split("\n").at(-1)).toMatch(/^Showing 1 of 2 rows; .*page with LIMIT and OFFSET\.$/);
  });
});

describe("query_events — wrong filters", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("an unknown source or type is an error listing the valid ones", async () => {
    const handlers = captureHandlers(db);
    const text = async (name: string, args: Record<string, unknown>) => {
      const result = await handlers.get(name)!(args);
      expect(result.isError).toBe(true);
      return result.content[0].text;
    };
    const source = await text("query_events", { source: "spotfy" });
    expect(source).toStartWith('Error: Unknown source "spotfy". Sources: ');
    expect(source).toContain(" spotify,");

    expect(await text("query_events", { source: "spotify", type: "listen:trak" }))
      .toStartWith('Error: Unknown type "listen:trak" for spotify. Its types: listen:track, ');
    expect(await text("query_events", { source: "spotify", type: "message:dm" })).toContain(" Declared by: discord, ");
    expect(await text("query_events", { type: "lisen" })).toMatch(/^Error: Unknown type "lisen": no source declares it\. Types start with: .*\blisten\b.*\. Pass a source to list its types\.$/);
    expect(await text("get_schema", { source: "spotify-playlists" })).toStartWith('Error: Source "spotify-playlists" holds no events. Sources: ');
    expect(await text("get_schema", { source: "spotify", type: "listen:track,listen:podcast" })).toBe("Error: get_schema takes one type.");
    expect(await text("get_context", { timestamp: "2026-07-01T10:00:00Z", exclude_source: "discord,claude-cod" }))
      .toStartWith('Error: Unknown source "claude-cod" in exclude_source. Sources: ');

    // Prefixes, declared wildcards and legacy types are known.
    for (const args of [{ type: "listen" }, { source: "spotify", type: "LISTEN:TRACK" }, { source: "facebook", type: "reaction:like" }, { source: "discord,spotify", type: "message,listen:track" }, { source: "call-recordings", type: "recording:incoming" }]) {
      expect((await handlers.get("query_events")!(args)).isError).toBeUndefined();
    }

    const long = await handlers.get("get_updates")!({ since: "id:0", sources: ["x".repeat(41_000)] });
    expect(long.isError).toBe(true);
    expect(long.content[0].text.length).toBeLessThan(1000);
  });

  test("a date in the wrong format is an error giving the format", async () => {
    const handlers = captureHandlers(db);
    const result = await handlers.get("query_events")!({ date: "14/11/2026" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Error: date "14/11/2026" is not a date as YYYY-MM-DD, e.g. 2026-11-14.');

    const impossible = await handlers.get("query_events")!({ start_date: "2026-11-31" });
    expect(impossible.isError).toBe(true);
    expect(impossible.content[0].text).toContain("is not a date as YYYY-MM-DD or an ISO 8601 time");

    const loose = await handlers.get("get_updates")!({ since: "2026/11/28" });
    expect(loose.isError).toBe(true);
    expect(loose.content[0].text).toStartWith('Error: since "2026/11/28" is not a date as YYYY-MM-DD or an ISO 8601 time');
    // search_mcp_tool_calls names the formats it takes, and refuses a day that does not exist in either.
    for (const since of ["2026-11-31T00:00:00Z", "2026-11-31 10:30:00"]) {
      const result = await handlers.get("search_mcp_tool_calls")!({ since });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("since must be an ISO timestamp with timezone");
    }
    expect((await handlers.get("search_mcp_tool_calls")!({ since: "2026-07-03 10:30:00" })).isError).toBeUndefined();
  });

  test("bounds with an offset, source lists on a date and declared wildcard types match what they say", async () => {
    insertEvent({ source: "spotify", type: "listen:track", timestamp: "2026-11-14T08:30:00.000Z", title: "Song" });
    insertEvent({ source: "discord", type: "message:dm", timestamp: "2026-11-14T08:40:00.000Z", content: "hi" });
    const handlers = captureHandlers(db);
    const ids = async (args: Record<string, unknown>) =>
      (await handlers.get("query_events")!(args)).content[0].text.match(/#\d+/g)?.length ?? 0;
    expect(await ids({ start_date: "2026-11-14T09:00:00+01:00", end_date: "2026-11-14T09:35:00+01:00" })).toBe(1);
    expect(await ids({ date: "2026-11-14", source: "discord,spotify" })).toBe(2);
    expect(await ids({ date: "2026-11-14", type: "listen:*" })).toBe(1);
    const grouped = await handlers.get("query_events")!({ source: "spotify", type: "listen:*", group_by_conversation: true });
    expect(grouped.content[0].text).toContain("1 hit in 1 group");
    db.prepare(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, people, raw_data, location_name)
      VALUES ('spotify', 'studio-1', 'test-account', 'listen:track', '2026-11-14T08:50:00.000Z', 'Studio song', '[]', '{}', 'Studio')
    `).run();
    for (const type of ["listen:track", "LISTEN:TRACK"]) expect(await ids({ location: "Studio", type })).toBe(1);
  });

  test("an empty result restates the filters applied", async () => {
    insertEvent({ source: "spotify", type: "listen:track", timestamp: "2026-07-01T10:00:00.000Z", title: "A song" });
    const result = await captureHandlers(db).get("query_events")!({ source: "spotify", type: "listen", date: "2026-07-02" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe('No events match source: "spotify", type: "listen", date: "2026-07-02".');
  });
});

describe("query_events — group_by_conversation", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("lists every conversation the hits fall in, most hits first", async () => {
    const insertHit = (conversationId: string, title: string, timestamp: string) => db.prepare(`
      INSERT INTO events (source, source_id, source_account, type, timestamp, title, content, people, raw_data, conversation_id)
      VALUES ('discord', ?, 'test', 'message:group', ?, ?, 'pizza tonight?', '["discord:111"]', '{}', ?)
    `).run(`${conversationId}-${timestamp}`, timestamp, title, conversationId);
    insertHit("c1", "Game night", "2026-07-01T10:00:00.000Z");
    insertHit("c1", "Game night", "2026-07-03T10:00:00.000Z");
    insertHit("c2", "Climbing", "2026-07-02T10:00:00.000Z");
    db.prepare(`INSERT INTO events (source, source_id, type, timestamp, title, raw_data) VALUES ('google-search', 's1', 'search', '2026-07-02T11:00:00.000Z', 'pizza near me', '{}')`).run();

    const handlers = captureHandlers(db);
    const all = (await handlers.get("query_events")!({ query: "pizza", group_by_conversation: true, exclude_source: "" })).content[0].text;
    expect(all.split("\n").slice(1)).toEqual([
      "[discord] Game night: 2 hits, 2026-07-01 to 2026-07-03, newest #2",
      "[google-search/search] 1 hit, 2026-07-02, newest #4",
      "[discord] Climbing: 1 hit, 2026-07-02, newest #3",
    ]);

    const top = (await handlers.get("query_events")!({ query: "pizza", group_by_conversation: true, limit: 1, exclude_source: "" })).content[0].text;
    expect(top).toContain("4 hits in 3 groups, most hits first. Showing the 1 with most hits; raise limit for the rest.");
  });
});

describe("query_events — exclude_source", () => {
  beforeEach(setup);
  afterEach(teardown);

  test("a keyword search over all sources leaves out AI sessions and recall, and says so", async () => {
    insertEvent({ source: "claude-code", type: "claude-code:message:user", timestamp: "2026-07-03T09:00:00.000Z", content: "plan the hike" });
    insertEvent({ source: "discord", type: "message:dm", timestamp: "2026-07-03T08:00:00.000Z", content: "hike on saturday?" });
    const handlers = captureHandlers(db);

    const plain = (await handlers.get("query_events")!({ query: "hike" })).content[0].text;
    expect(plain).toStartWith("Not searched: claude-code,");
    expect(plain).toContain('pass exclude_source: "" to include them');
    expect(plain).toContain("hike on saturday?");
    expect(plain).not.toContain("plan the hike");

    const all = (await handlers.get("query_events")!({ query: "hike", exclude_source: "" })).content[0].text;
    expect(all).not.toContain("Not searched");
    expect(all).toContain("plan the hike");

    const named = (await handlers.get("query_events")!({ query: "hike", exclude_source: "discord" })).content[0].text;
    expect(named).toContain("plan the hike");
    expect(named).not.toContain("hike on saturday?");
  });
});

describe("get_context — source filters", () => {
  beforeEach(setup);
  afterEach(teardown);

  function seedWindow(): number {
    const centerId = insertEvent({ source: "discord", type: "message:guild", timestamp: "2026-07-03T12:00:00.000Z", content: "match starts at 7" });
    insertEvent({ source: "claude-code", type: "claude-code:message:user", timestamp: "2026-07-03T12:30:00.000Z", content: "You are the review coordinator" });
    insertEvent({ source: "spotify", type: "listen:track", timestamp: "2026-07-03T13:00:00.000Z", title: "Some Track" });
    return centerId;
  }

  test("exclude_source drops the listed sources from the window", async () => {
    const centerId = seedWindow();

    const handlers = captureHandlers(db);
    const result = await handlers.get("get_context")!({ event_id: centerId, exclude_source: "claude-code" });

    const text = result.content[0].text;
    expect(text).toContain("match starts at 7");
    expect(text).toContain("spotify");
    expect(text).not.toContain("claude-code");
  });

  test("same_conversation keeps to the anchor event's conversation", async () => {
    const anchorId = insertEvent({ source: "discord", type: "message:guild", timestamp: "2026-07-03T12:00:00.000Z", title: "game night", content: "match starts at 7" });
    insertEvent({ source: "discord", type: "message:guild", timestamp: "2026-07-03T12:05:00.000Z", title: "game night", content: "I'm in" });
    insertEvent({ source: "discord", type: "message:guild", timestamp: "2026-07-03T12:01:00.000Z", title: "other channel", content: "unrelated chatter" });
    const handlers = captureHandlers(db);

    const text = (await handlers.get("get_context")!({ event_id: anchorId, same_conversation: true })).content[0].text;
    expect(text).toContain("match starts at 7");
    expect(text).toContain("I'm in");
    expect(text).not.toContain("unrelated chatter");

    const noAnchor = await handlers.get("get_context")!({ timestamp: "2026-07-03T12:00:00.000Z", same_conversation: true });
    expect(noAnchor.isError).toBe(true);
  });

  test("source restricts the window to the listed sources", async () => {
    const centerId = seedWindow();

    const handlers = captureHandlers(db);
    const result = await handlers.get("get_context")!({ event_id: centerId, source: "discord,spotify" });

    const text = result.content[0].text;
    expect(text).toContain("match starts at 7");
    expect(text).toContain("spotify");
    expect(text).not.toContain("claude-code");
  });
});

describe("get_context — a window holding more events than limit", () => {
  beforeEach(setup);
  afterEach(teardown);

  const at = (minute: number) => new Date(Date.UTC(2026, 6, 3, 12, minute)).toISOString();
  const track = (timestamp: string) => insertEvent({ source: "spotify", type: "listen:track", timestamp, title: "Some Track" });
  const tracks = (count: number) => Array.from({ length: count }, (_, minute) => track(at(minute)));
  const shownIds = (reply: string) => [...reply.matchAll(/^\d\d:\d\d #(\d+)/gm)].map((match) => Number(match[1]));

  const read = async (args: Record<string, unknown>) => {
    const result = await captureHandlers(db).get("get_context")!({ hours_window: 24, ...args });
    expect(result.isError).toBeUndefined();
    const reply = result.content[0].text;
    expect(reply.length).toBeLessThanOrEqual(REPLY_CHAR_BUDGET);
    return reply;
  };

  /** The first reply's ids, then each page's following its earlier and its later cursors to the end. */
  async function walk(args: Record<string, unknown>) {
    const follow = async (pointer: "earlier events" | "later ones") => {
      const pages: number[][] = [];
      let reply = await read(args);
      for (let page = 0; page < 60; page++) {
        const cursor = reply.match(new RegExp(`${pointer}: the same arguments with cursor: "([^"]+)"`))?.[1];
        if (!cursor) return pages;
        reply = await read({ ...args, cursor });
        pages.push(shownIds(reply));
      }
      throw new Error(`did not reach the end of the ${pointer}`);
    };
    const [first, earlier, later] = [shownIds(await read(args)), await follow("earlier events"), await follow("later ones")];
    return { first, earlier, later, all: [...[...earlier].reverse().flat(), ...first, ...later.flat()] };
  }

  test("shows the events nearest the requested one, and pages both ways through the rest once each", async () => {
    const ids = tracks(20);
    const { first, earlier, later } = await walk({ event_id: ids[10], limit: 5 });
    expect(first).toEqual(ids.slice(8, 13));
    expect(earlier).toEqual([ids.slice(3, 8), ids.slice(0, 3)]);
    expect(later).toEqual([ids.slice(13, 18), ids.slice(18)]);
  });

  test("says which way each page goes, and offers none past an end of the window", async () => {
    const ids = tracks(20);
    const first = await read({ event_id: ids[10], limit: 5 });
    expect(first).toStartWith(`Showing 5 events around event #${ids[10]}, oldest first. Next page: earlier events: the same arguments with cursor: "${at(8)}_${ids[8]}"; later ones: the same arguments with cursor: "after:${at(12)}_${ids[12]}".\n`);
    expect(await read({ event_id: ids[10], limit: 5, cursor: `${at(8)}_${ids[8]}` }))
      .toStartWith(`Showing 5 earlier events, oldest first. Next page: earlier events: the same arguments with cursor: "${at(3)}_${ids[3]}".\n`);
    expect(await read({ event_id: ids[10], limit: 5, cursor: `after:${at(12)}_${ids[12]}` }))
      .toStartWith(`Showing 5 later events, oldest first. Next page: later ones: the same arguments with cursor: "after:${at(17)}_${ids[17]}".\n`);
    expect(await read({ event_id: ids[10], limit: 5, cursor: `${at(3)}_${ids[3]}` })).toStartWith("Showing 3 earlier events, oldest first; the window holds none before them.\n");
    // A window that fits says nothing of pages.
    expect(await read({ event_id: ids[10], limit: 20 })).toStartWith("20 events, oldest first.\n");
  });

  test("fills the page from the other side near an edge of the window", async () => {
    const ids = tracks(20);
    for (const [center, first] of [[0, [0, 5]], [1, [0, 5]], [18, [15, 20]], [19, [15, 20]]] as const) {
      const walked = await walk({ event_id: ids[center], limit: 5 });
      expect(walked.first).toEqual(ids.slice(...first));
      expect(walked.all).toEqual(ids);
    }
    // The edge of the window, not of the data: two hours either side, the end left out.
    const hourly = Array.from({ length: 6 }, (_, hour) => track(new Date(Date.UTC(2026, 6, 10, hour)).toISOString()));
    expect((await walk({ event_id: hourly[3], hours_window: 2, limit: 1 })).all).toEqual(hourly.slice(1, 5));
  });

  test("limit 1 is the requested event, and pages on one at a time", async () => {
    const ids = tracks(6);
    for (const center of [0, 3, 5]) {
      const walked = await walk({ event_id: ids[center], limit: 1 });
      expect(walked.first).toEqual([ids[center]]);
      expect(walked.all).toEqual(ids);
    }
  });

  test("events that share a timestamp come once each, whichever is the center", async () => {
    const ids = [track(at(0)), ...Array.from({ length: 7 }, () => track(at(1))), track(at(2))];
    for (const center of ids) {
      for (const limit of [1, 2, 3, 4]) {
        const walked = await walk({ event_id: center, limit });
        expect(walked.first).toContain(center);
        expect(walked.all).toEqual(ids);
      }
    }
  });

  test("the event keeps its place among others of its time, however its source writes UTC", async () => {
    for (const [day, suffix] of [["04", "Z"], ["06", "+00:00"], ["08", ".000Z"]]) {
      const ids = Array.from({ length: 7 }, () => track(`2026-07-${day}T00:00:00${suffix}`));
      const walked = await walk({ event_id: ids[3], hours_window: 1, limit: 3 });
      expect(walked.first).toEqual(ids.slice(2, 5));
      expect(walked.all).toEqual(ids);
    }
  });

  test("same_conversation centers on the event among its conversation's messages", async () => {
    const message = (minute: number, title: string) => insertEvent({
      source: "discord", type: "message:guild", timestamp: at(minute), title, content: `at ${minute}`,
    });
    const chat = Array.from({ length: 12 }, (_, i) => {
      message(2 * i, "other channel");
      return message(2 * i + 1, "game night");
    });
    const walked = await walk({ event_id: chat[6], limit: 3, same_conversation: true });
    expect(walked.first).toEqual(chat.slice(5, 8));
    expect(walked.all).toEqual(chat);
  });

  test("a time centers the page on the events either side of it", async () => {
    const ids = tracks(20);
    const halfPastTen = new Date(Date.UTC(2026, 6, 3, 12, 10, 30)).toISOString();
    const between = await walk({ timestamp: halfPastTen, limit: 4 });
    expect(between.first).toEqual(ids.slice(9, 13));
    expect(between.all).toEqual(ids);
    expect(await read({ timestamp: halfPastTen, limit: 4 })).toStartWith(`Showing 4 events around ${halfPastTen}, oldest first. Next page: earlier events: `);
    // A time with no zone is UTC, as in the other tools, wherever the service runs.
    expect(await read({ timestamp: "2026-07-03T12:10:30", limit: 4 })).toBe(await read({ timestamp: halfPastTen, limit: 4 }));
    // The nearest event comes first of all, whichever side of the time it is on.
    for (const [second, nearest] of [[10, 10], [50, 11]]) {
      const timestamp = new Date(Date.UTC(2026, 6, 3, 12, 10, second)).toISOString();
      expect((await walk({ timestamp, limit: 1 })).first).toEqual([ids[nearest]]);
      for (const limit of [1, 2, 3]) expect((await walk({ timestamp, limit })).all).toEqual(ids);
    }
    // An event at that very time, a time past every event, and one before them all.
    expect((await walk({ timestamp: at(10), limit: 1 })).first).toEqual([ids[10]]);
    for (const [minute, limit] of [[90, 1], [90, 5], [-30, 1], [-30, 5]]) {
      expect((await walk({ timestamp: at(minute), limit })).all).toEqual(ids);
    }
  });

  test("an event stored with a UTC offset is at the center of its own window", async () => {
    // Google Health keeps the local time: 20:10 the day before is 04:10 UTC.
    const nearby = Array.from({ length: 6 }, (_, i) => track(new Date(Date.UTC(2026, 6, 3, 4, 2 * i + 5)).toISOString()));
    const sleep = insertEvent({ source: "google-health", type: "sleep", timestamp: "2026-07-02T20:10:00.000-08:00", title: "Sleep" });
    for (const hours_window of [1, 24]) {
      for (const limit of [1, 3, 50]) {
        const walked = await walk({ event_id: sleep, hours_window, limit });
        expect(walked.first).toContain(sleep);
        expect(walked.all).toEqual([...nearby.slice(0, 3), sleep, ...nearby.slice(3)]);
      }
    }
  });

  test("the requested event is shown even when a source filter or the window leaves it out", async () => {
    const ids = tracks(3);
    const asked = insertEvent({ source: "claude-code", type: "claude-code:message:user", timestamp: at(1), content: "plan the hike" });
    for (const filter of [{ exclude_source: "claude-code" }, { source: "spotify" }]) {
      expect(shownIds(await read({ event_id: asked, ...filter }))).toEqual([ids[0], ids[1], asked, ids[2]]);
    }
    expect(shownIds(await read({ event_id: asked, hours_window: 0 }))).toEqual([asked]);
  });

  test("a page cut to the reply's size keeps the requested event, and loses nothing", async () => {
    // Each takes a tenth of a reply, so limit does not end a page.
    const ids = Array.from({ length: 40 }, (_, minute) => insertEvent({
      source: "google-keep", type: "note:text", timestamp: at(minute), title: `Note ${minute}`, content: "word ".repeat(800),
    }));
    for (const center of [0, 20, 39]) {
      const walked = await walk({ event_id: ids[center], limit: 500, full_content: true });
      expect(walked.first).toContain(ids[center]);
      expect(walked.first.length).toBeLessThan(ids.length);
      expect(walked.all).toEqual(ids);
    }
    const reply = await read({ event_id: ids[20], limit: 500, full_content: true });
    expect(reply).toMatch(/\nShowing \d+ events around event #\d+, oldest first\. Next page: earlier events: [^\n]*; later ones: [^\n]*"\.\n$/);
  });

  test("a time given with an event is the center, and an event with no time is shown alone", async () => {
    const ids = tracks(20);
    expect(shownIds(await read({ event_id: ids[2], timestamp: at(10), limit: 3 }))).toEqual(ids.slice(9, 12));
    expect(await read({ event_id: ids[2], timestamp: "2020-01-01T00:00:00Z" })).toBe("No events found.");
    const undated = Number(db.prepare("INSERT INTO events (source, source_id, type, title, raw_data) VALUES ('reddit', 'vote', 'vote:up', 'A post', '{}')").run().lastInsertRowid);
    expect(await read({ event_id: undated })).toContain(`## undated\n[reddit/vote:up]\n#${undated} A post`);
    expect(await read({ event_id: undated, cursor: `${at(8)}_${ids[8]}` })).toBe("No events found.");
  });

  test("a cursor no reply gives is refused, and one from outside the window stays within it", async () => {
    const ids = tracks(3);
    for (const cursor of ["garbage", "garbage_1", "after:", "after:garbage_1", "__null_1", "after:__null_1"]) {
      expect((await captureHandlers(db).get("get_context")!({ event_id: ids[1], cursor })).isError).toBe(true);
    }
    const [before, after] = ["2026-06-01T00:00:00.000Z_1", "2026-08-01T00:00:00.000Z_1"];
    track("2026-06-15T00:00:00.000Z");
    track("2026-07-15T00:00:00.000Z");
    expect(shownIds(await read({ event_id: ids[1], cursor: `after:${before}` }))).toEqual([ids[0], ids[2]]);
    expect(shownIds(await read({ event_id: ids[1], cursor: after }))).toEqual([ids[0], ids[2]]);
  });
});

describe("MCP tool handlers — MCP session history", () => {
  let appDb: Database;

  beforeEach(() => {
    setup();
    appDb = new Database(":memory:");
    appDb.exec("PRAGMA foreign_keys = ON");
    initAppStateDb(appDb);
  });

  afterEach(() => {
    appDb.close();
    teardown();
  });

  function insertSession(id: string, transport: "http" | "stdio", clientName: string): void {
    appDb.prepare(`
      INSERT INTO mcp_sessions (id, transport, client_name, created_at, last_activity_at)
      VALUES (?, ?, ?, '2026-07-03 10:00:00', '2026-07-03 10:05:00')
    `).run(id, transport, clientName);
  }

  function insertCall(options: {
    sessionId: string;
    toolName: string;
    argsJson: string;
    resultText: string;
    isError: boolean;
    createdAt: string;
  }): void {
    appDb.prepare(`
      INSERT INTO mcp_tool_calls (
        session_id, tool_name, args_json, args_chars, result_text, result_chars,
        is_error, truncated, duration_ms, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 12, ?)
    `).run(
      options.sessionId,
      options.toolName,
      options.argsJson,
      options.argsJson.length,
      options.resultText,
      options.resultText.length,
      options.isError ? 1 : 0,
      options.createdAt,
    );
  }

  test("search_mcp_tool_calls lists sessions, and \"current\" scopes to the caller's session", async () => {
    insertSession("history-session-1", "http", "Test Client");
    insertSession("stdio-self-session", "stdio", "Stdio Client");
    insertCall({
      sessionId: "history-session-1",
      toolName: "get_context",
      argsJson: "{\"event_id\":7}",
      resultText: "context",
      isError: false,
      createdAt: "2026-07-03 10:04:00",
    });
    insertCall({
      sessionId: "stdio-self-session",
      toolName: "query_events",
      argsJson: "{\"query\":\"coffee\"}",
      resultText: "ok",
      isError: false,
      createdAt: "2026-07-03 10:05:00",
    });

    const handlers = captureHandlers(db, { appStateDb: appDb, defaultSessionId: () => "stdio-self-session" });
    const list = (await handlers.get("search_mcp_tool_calls")!({ sessions: true })).content[0].text;
    expect(list).toContain("`history-session-1`");
    expect(list).toContain("calls: 1");
    expect(list).toContain("errors: 0");

    const http = (await handlers.get("search_mcp_tool_calls")!(
      { session_id: "current" },
      { sessionId: "history-session-1", requestId: "req-1" },
    )).content[0].text;
    expect(http).toContain("# MCP session `history-session-1`");
    expect(http).toContain("- Client: Test Client");
    expect(http).toContain("`get_context`");
    expect(http).not.toContain("`query_events`");

    // stdio requests carry no session id; the transport's own one stands in.
    const stdio = (await handlers.get("search_mcp_tool_calls")!({ session_id: "current" }, { requestId: "req-2" })).content[0].text;
    expect(stdio).toContain("`query_events`");
    expect(stdio).not.toContain("`get_context`");
  });

  test("search_mcp_tool_calls refuses \"current\" when the request names no session", async () => {
    const handlers = captureHandlers(db, { appStateDb: appDb });
    const result = await handlers.get("search_mcp_tool_calls")!({ session_id: "current" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"current" names no session');
  });

  test("search_mcp_tool_calls filters across sessions", async () => {
    insertSession("history-session-a", "http", "Client A");
    insertSession("history-session-b", "stdio", "Client B");
    insertCall({
      sessionId: "history-session-a",
      toolName: "query_events",
      argsJson: "{\"query\":\"coffee\"}",
      resultText: "ok",
      isError: false,
      createdAt: "2026-07-03 09:00:00",
    });
    insertCall({
      sessionId: "history-session-a",
      toolName: "run_sql",
      argsJson: "{\"sql\":\"bad\"}",
      resultText: "Error: bad SQL",
      isError: true,
      createdAt: "2026-07-03 10:00:00",
    });
    insertCall({
      sessionId: "history-session-b",
      toolName: "query_events",
      argsJson: "{\"query\":\"tea\"}",
      resultText: "Error: bad args",
      isError: true,
      createdAt: "2026-07-03 11:00:00",
    });

    const handlers = captureHandlers(db, { appStateDb: appDb });
    const crossSession = await handlers.get("search_mcp_tool_calls")!({
      tool_name: "query_events",
      errors_only: true,
      since: "2026-07-03T10:30:00Z",
    });
    expect(crossSession.content[0].text).toContain("- Session: `history-session-b`");
    expect(crossSession.content[0].text).toContain("`query_events`");
    expect(crossSession.content[0].text).not.toContain("history-session-a");

    const scoped = await handlers.get("search_mcp_tool_calls")!({
      session_id: "history-session-a",
      errors_only: true,
    });
    expect(scoped.content[0].text).toContain("`run_sql`");
    expect(scoped.content[0].text).not.toContain("`query_events`");

    const unknown = await handlers.get("search_mcp_tool_calls")!({ session_id: "no-such-session" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain("MCP session not found: no-such-session");
  });

  test("search_mcp_tool_calls rejects loose since values before querying", async () => {
    const handlers = captureHandlers(db, { appStateDb: appDb });
    const result = await handlers.get("search_mcp_tool_calls")!({
      since: "July 3, 2026",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("since must be an ISO timestamp with timezone");
  });
});
