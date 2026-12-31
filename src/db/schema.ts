import { MAX_LEAD_MS, MAX_OFFSET_MS, RING_SLACK_MS, callTypeClause } from "../platforms/call-recordings/shared/calls";
import { Database } from "./sqlite";
import { ensureDiscordAttachmentRetryIndex } from "../platforms/discord/attachment-retry-index";
import { PENDING_POLL_VOTERS_INDEX, PENDING_POLL_VOTERS_WHERE, POLL_VOTER_ORDER } from "../platforms/discord/poll-voter-queries";
import { CHECKPOINT_SOURCES, initFileCheckpoints } from "../ingest/file-checkpoints";
import { PLATFORM_METAS } from "../platforms/metas";
import type { PlatformMeta } from "../platforms/types";
import type { AttachmentStatus } from "../shared/attachments";
import { applyConnectionPragmas } from "./connection";
import { SOCIAL_SOURCES } from "../shared/grouping";
import { CODING_AGENT_SOURCES_SQL, codingAgentProjectSql } from "./coding-agent-conversations";
import { conversationEventEligibilityClause, conversationTypeClause } from "./conversation-types";
import { assertNoLocalDbMarker, getDbPathInfo, getTimelineDbPath } from "./paths";

/**
 * Valid platforms for qualified identifiers (platform:id format).
 * Used by parsers and migration scripts to create/validate identities.
 */
export const VALID_PLATFORMS = (PLATFORM_METAS as readonly PlatformMeta[]).flatMap(
  (meta) => meta.identityPlatforms ?? [],
) as readonly Platform[];

type IdentityPlatformsOf<Meta> = Meta extends { identityPlatforms: readonly (infer Id)[] } ? Id : never;

export type Platform = IdentityPlatformsOf<(typeof PLATFORM_METAS)[number]>;

/**
 * SQL expression that computes a normalized name from an identities row.
 * Used for the stored normalized_name column (via triggers) and backfill.
 * Must match the JS normalizeIdentityName() logic in identities.ts.
 */
export const NORMALIZE_NAME_EXPR = (prefix: string) => `
  TRIM(LOWER(REPLACE(REPLACE(REPLACE(
    CASE
      WHEN ${prefix}.display_name LIKE 'name:%' THEN substr(${prefix}.display_name, 6)
      WHEN ${prefix}.display_name IS NOT NULL AND LENGTH(TRIM(${prefix}.display_name)) > 0 THEN ${prefix}.display_name
      WHEN ${prefix}.username IS NOT NULL AND LENGTH(TRIM(${prefix}.username)) > 0 THEN ${prefix}.username
      WHEN ${prefix}.platform_id LIKE 'name:%' THEN substr(${prefix}.platform_id, 6)
      ELSE ${prefix}.platform_id
    END
  , '_', ' '), '.', ' '), '-', ' ')))
`;

const VALID_PLATFORMS_SET = new Set<string>(VALID_PLATFORMS);
const ISO_TIMESTAMP_GLOB =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*";

/**
 * Check if an identifier is properly qualified (platform:id format with valid platform).
 * Returns true for "discord:123456", false for "Name :)" or "Title: Subtitle".
 */
export function isQualifiedIdentifier(value: string): boolean {
  const colonIndex = value.indexOf(":");
  if (colonIndex === -1) return false;
  const platform = value.slice(0, colonIndex);
  return VALID_PLATFORMS_SET.has(platform);
}

/**
 * Check if a string is a valid platform.
 */
export function isValidPlatform(value: string): value is Platform {
  return VALID_PLATFORMS_SET.has(value);
}

/**
 * Assert that a string is a valid platform, throwing if not.
 */
export function assertPlatform(value: string): asserts value is Platform {
  if (!VALID_PLATFORMS_SET.has(value)) {
    throw new Error(`Invalid platform: ${value}`);
  }
}

const DB_PATH = getTimelineDbPath();

// Validate DB path at module load time - catches misconfigured parsers early
const dbPathInfo = getDbPathInfo(DB_PATH);
assertNoLocalDbMarker(dbPathInfo, dbPathInfo.resolvedDbPath, "database");

export function getDb(): Database {
  const db = new Database(DB_PATH);
  applyConnectionPragmas(db);
  return db;
}

/**
 * Get the SQL definition of a trigger from sqlite_master.
 * Returns null if the trigger doesn't exist.
 */
function getTriggerSql(db: Database, name: string): string | null {
  const result = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
    .get(name) as { sql: string } | null;
  return result?.sql || null;
}

/**
 * Normalize SQL for comparison by collapsing whitespace.
 */
function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

/**
 * Check if a trigger exists with the expected SQL definition.
 */
function triggerMatches(db: Database, name: string, expectedSql: string): boolean {
  const existing = getTriggerSql(db, name);
  if (!existing) return false;
  return normalizeSql(existing) === normalizeSql(expectedSql);
}

/**
 * Ensure a trigger exists with the expected definition.
 * Only drops and recreates if the trigger is missing or has a different definition.
 */
function ensureTrigger(db: Database, name: string, createSql: string): void {
  if (!triggerMatches(db, name, createSql)) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    db.exec(createSql);
  }
}

function getIndexSql(db: Database, name: string): string | null {
  const result = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?")
    .get(name) as { sql: string } | null;
  return result?.sql || null;
}

function indexMatches(db: Database, name: string, expectedSql: string): boolean {
  const existing = getIndexSql(db, name);
  if (!existing) return false;
  return normalizeSql(existing) === normalizeSql(expectedSql);
}

function ensureIndex(db: Database, name: string, createSql: string): void {
  if (!indexMatches(db, name, createSql)) {
    db.exec(`DROP INDEX IF EXISTS ${name}`);
    db.exec(createSql);
  }
}

/**
 * Create the stemmed full-text index, filling it from events when it is new.
 * Building it reads every event's text, so on a large database the first
 * startup after it was added takes a few minutes.
 */
function ensureStemmedFts(db: Database): void {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events_fts_stemmed'")
    .get();
  if (exists) return;

  const hasEvents = db.prepare("SELECT 1 FROM events LIMIT 1").get() !== null;
  if (hasEvents) console.log("Building stemmed full-text index...");
  const startedAt = performance.now();
  db.transaction(() => {
    db.exec(`
      CREATE VIRTUAL TABLE events_fts_stemmed USING fts5(
        title,
        content,
        location_name,
        content=events,
        content_rowid=id,
        tokenize='porter unicode61',
        detail=none
      )
    `);
    db.exec(`INSERT INTO events_fts_stemmed(events_fts_stemmed) VALUES('rebuild')`);
  })();
  if (hasEvents) console.log(`Stemmed full-text index built (${((performance.now() - startedAt) / 1000).toFixed(1)}s)`);
}

/** Rebuild both full-text indexes from events, after bulk writes with the FTS triggers dropped. */
export function rebuildFullTextIndexes(db: Database): void {
  db.exec(`INSERT INTO events_fts(events_fts) VALUES('rebuild')`);
  db.exec(`INSERT INTO events_fts_stemmed(events_fts_stemmed) VALUES('rebuild')`);
}

export function createEventPeoplePageIndex(db: Database) {
  ensureIndex(db, "idx_event_people_page",
    `CREATE INDEX idx_event_people_page ON event_people(person, timestamp DESC, event_id DESC, is_sender)`);
}

export function initDb(db: Database) {
  // Callers that opened their own connection (tests, scripts) get the same
  // connection setup as getDb() gives.
  applyConnectionPragmas(db);

  // One transaction commits the whole schema at once instead of once per
  // statement, and a failing migration leaves no partially applied schema.
  db.transaction(() => createSchema(db)).immediate();
}

export function initJellyfinActivityEvidence(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jellyfin_activity_evidence (
      server_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      log_id INTEGER NOT NULL,
      raw_data TEXT NOT NULL,
      PRIMARY KEY (server_id, log_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS jellyfin_activity_user ON jellyfin_activity_evidence(server_id, user_id);
  `);
}

function createSchema(db: Database) {
  // Core events table - unified timeline
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,

      -- Source tracking
      source TEXT NOT NULL,           -- 'spotify', 'discord', 'google-location', etc.
      source_id TEXT,                 -- Original ID from source (spotify track uri, message id, etc.)
      source_account TEXT,            -- Which account this came from (for multiple accounts per source)

      -- Event classification
      type TEXT NOT NULL,             -- 'listen', 'message', 'location', 'photo', etc.

      -- Temporal (timestamp nullable for events without dates, e.g., Reddit votes)
      timestamp TEXT,                 -- ISO 8601, null for dateless events
      end_timestamp TEXT,             -- For durations (listening, location dwell time)
      duration_ms INTEGER,            -- Precomputed duration in milliseconds

      -- Content (searchable)
      title TEXT,                     -- Track name, message snippet, photo caption, etc.
      content TEXT,                   -- Full content for search (artist + album, full message, etc.)

      -- Location (optional)
      latitude REAL,
      longitude REAL,
      location_name TEXT,

      -- Entities (JSON arrays for flexible linking)
      people JSON,                    -- ["person_id_1", "person_id_2"]
      tags JSON,                      -- ["work", "travel", "music"]

      -- Raw data preservation
      raw_data JSON NOT NULL,         -- Original import data, never modified

      -- Metadata
      imported_at TEXT NOT NULL DEFAULT (datetime('now')),
      import_batch TEXT,              -- Group imports together for easy re-import

      -- Unique constraint to prevent duplicates
      UNIQUE(source, source_id, source_account)
    )
  `);

  initJellyfinActivityEvidence(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS jellyfin_artwork (
      account TEXT NOT NULL,
      item_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('stored', 'missing', 'failed')),
      checked_at INTEGER NOT NULL DEFAULT (unixepoch()),
      storage_path TEXT,
      content_hash TEXT,
      file_size INTEGER,
      PRIMARY KEY (account, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_jellyfin_artwork_hash ON jellyfin_artwork(content_hash);
    CREATE INDEX IF NOT EXISTS idx_jellyfin_artwork_status ON jellyfin_artwork(status, checked_at);
  `);

  // Migration: add conversation_id column. Stable conversation identity from
  // raw_data (e.g. Discord channel snowflake) — survives channel/group renames
  // that otherwise change `title`.
  try { db.exec(`ALTER TABLE events ADD COLUMN conversation_id TEXT`); } catch { /* already exists */ }

  // When a source confirms that an event has been deleted, retain the archived
  // event and record when Timeline observed the deletion. This is deliberately
  // not named `deleted_at`: source APIs rarely expose the actual deletion time.
  try { db.exec(`ALTER TABLE events ADD COLUMN source_deleted_observed_at TEXT`); } catch { /* already exists */ }

  // Superseded source snapshots. The current snapshot remains in events; rows
  // are created lazily only when a later observation changes an event.
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      observed_at TEXT NOT NULL,
      source_edited_at TEXT,
      raw_data JSON NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_event_versions_event_observed ON event_versions(event_id, observed_at)`);
  ensureTrigger(
    db,
    "event_versions_event_ad",
    `CREATE TRIGGER event_versions_event_ad AFTER DELETE ON events BEGIN
      DELETE FROM event_versions WHERE event_id = OLD.id;
    END`,
  );

  // Per-renderer sweep progress. A row at version N means every event for the
  // source through last_event_id has been considered by renderer version N.
  db.exec(`
    CREATE TABLE IF NOT EXISTS render_sweep_state (
      source TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      last_event_id INTEGER NOT NULL,
      updated_at TEXT
    )
  `);

  // Indexes for common queries
  // Covers timestamp-range queries that also read source or location without
  // table lookups. Its timestamp prefix also serves timestamp-only lookups.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_events_timestamp_source_location ON events(timestamp, source, location_name)`
  );
  db.exec(`DROP INDEX IF EXISTS idx_events_timestamp`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_type ON events(type)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_source_type ON events(source, type)`);
  // Covers date-filtered per-source aggregations without table lookups; also
  // serves source-only lookups, so the prefix-redundant idx_events_source is
  // dropped (created after, so an interrupted init never leaves neither).
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_source_timestamp ON events(source, timestamp)`);
  db.exec(`DROP INDEX IF EXISTS idx_events_source`);
  ensureIndex(db, PENDING_POLL_VOTERS_INDEX, `CREATE INDEX ${PENDING_POLL_VOTERS_INDEX}
    ON events(source_account, ${POLL_VOTER_ORDER})
    WHERE ${PENDING_POLL_VOTERS_WHERE}`);
  // Keep contact lookups off the much larger event payload pages.
  ensureIndex(db, "idx_events_contact",
    `CREATE INDEX idx_events_contact ON events(id, type, source, source_account, conversation_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_source_id ON events(source, id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_events_location ON events(latitude, longitude) WHERE latitude IS NOT NULL`);
  ensureIndex(
    db,
    "idx_events_conversation_id",
    `CREATE INDEX idx_events_conversation_id ON events(source, source_account, conversation_id, timestamp) WHERE conversation_id IS NOT NULL AND ${conversationTypeClause()}`,
  );
  // Serves the summary triggers' per-title bound probes (one conversation, one
  // title, ordered by timestamp), so they stay index lookups even when other
  // conversations in the same source and account share the title. It replaces
  // the title-keyed idx_events_conversations, which is dropped first so the new
  // index can reuse its pages.
  db.exec(`DROP INDEX IF EXISTS idx_events_conversations`);
  ensureIndex(
    db,
    "idx_events_conversation_titles",
    `CREATE INDEX idx_events_conversation_titles ON events(source, source_account, conversation_id, title, timestamp) WHERE ${conversationEventEligibilityClause()} AND conversation_id IS NOT NULL`,
  );

  ensureEventDaySources(db);
  ensureEventTypeCounts(db);

  migrateConversationSummariesToConversationIds(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      source TEXT NOT NULL,
      source_account TEXT,
      source_account_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      message_count INTEGER NOT NULL,
      first_message TEXT,
      last_message TEXT,
      latest_title_timestamp TEXT,
      latest_title_event_id INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (source, source_account_key, conversation_id)
    )
  `);
  ensureIndex(
    db,
    "idx_conversation_summaries_list",
    `CREATE INDEX idx_conversation_summaries_list ON conversation_summaries(last_message DESC, source, source_account_key, conversation_id)`,
  );
  ensureIndex(
    db,
    "idx_conversation_summaries_source_list",
    `CREATE INDEX idx_conversation_summaries_source_list ON conversation_summaries(source, last_message DESC)`,
  );
  ensureIndex(
    db,
    "idx_conversation_summaries_title",
    `CREATE INDEX idx_conversation_summaries_title ON conversation_summaries(title)`,
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summary_titles (
      source TEXT NOT NULL,
      source_account_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      first_seen TEXT,
      last_seen TEXT,
      message_count INTEGER NOT NULL,
      PRIMARY KEY (source, source_account_key, conversation_id, title),
      FOREIGN KEY (source, source_account_key, conversation_id)
        REFERENCES conversation_summaries(source, source_account_key, conversation_id)
        ON DELETE CASCADE
    )
  `);
  ensureIndex(
    db,
    "idx_conversation_summary_titles_title",
    `CREATE INDEX idx_conversation_summary_titles_title ON conversation_summary_titles(title)`,
  );

  // Conversations kept as raw data but left out of conversation lists:
  // provider-native transcripts of an agent session that an orchestrator
  // (T3 Code) already records as the canonical conversation, and agent
  // sessions spawned only to generate a title. See superseded-conversations.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS superseded_conversations (
      source TEXT NOT NULL,
      source_account TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('orchestrated', 'title_generation')),
      canonical_source TEXT,
      canonical_source_account TEXT,
      canonical_conversation_id TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (source, source_account, conversation_id)
    )
  `);

  ensureConversationSummaryTriggers(db);
  ensureConversationSummariesBackfilled(db);
  ensureCodingAgentConversations(db);

  // FTS5 for full-text search. events_fts indexes words as written (exact
  // phrases and prefix queries); events_fts_stemmed reduces English words to
  // their stems so plain search terms match other word endings. It answers
  // single words only, so it stores no positions (detail=none).
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
      title,
      content,
      location_name,
      content=events,
      content_rowid=id
    )
  `);
  ensureStemmedFts(db);

  // FTS triggers - only recreate if missing or different from expected
  ensureTrigger(
    db,
    "events_ai",
    `CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
      INSERT INTO events_fts(rowid, title, content, location_name)
      VALUES (NEW.id, NEW.title, NEW.content, NEW.location_name);
      INSERT INTO events_fts_stemmed(rowid, title, content, location_name)
      VALUES (NEW.id, NEW.title, NEW.content, NEW.location_name);
    END`
  );

  ensureTrigger(
    db,
    "events_ad",
    `CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
      INSERT INTO events_fts(events_fts, rowid, title, content, location_name)
      VALUES ('delete', OLD.id, OLD.title, OLD.content, OLD.location_name);
      INSERT INTO events_fts_stemmed(events_fts_stemmed, rowid, title, content, location_name)
      VALUES ('delete', OLD.id, OLD.title, OLD.content, OLD.location_name);
    END`
  );

  ensureTrigger(
    db,
    "events_au",
    `CREATE TRIGGER events_au AFTER UPDATE ON events BEGIN
      INSERT INTO events_fts(events_fts, rowid, title, content, location_name)
      VALUES ('delete', OLD.id, OLD.title, OLD.content, OLD.location_name);
      INSERT INTO events_fts(rowid, title, content, location_name)
      VALUES (NEW.id, NEW.title, NEW.content, NEW.location_name);
      INSERT INTO events_fts_stemmed(events_fts_stemmed, rowid, title, content, location_name)
      VALUES ('delete', OLD.id, OLD.title, OLD.content, OLD.location_name);
      INSERT INTO events_fts_stemmed(rowid, title, content, location_name)
      VALUES (NEW.id, NEW.title, NEW.content, NEW.location_name);
    END`
  );

  ensureEventTextChanges(db);

  // Guard: timestamp and end_timestamp, when present, must be full ISO
  // datetimes (date + 'T' + time). A bare 'YYYY-MM-DD' sorts before the day
  // view's lower bound ('YYYY-MM-DDT00:00:00'), so a bare `timestamp` is
  // silently excluded from /timeline?date=... while still appearing in search
  // (the bug that bit the Amex and LinkedIn parsers), and a bare `end_timestamp`
  // breaks the lexicographic comparisons that assume the column is ISO (e.g.
  // wakatime's `excluded.end_timestamp > events.end_timestamp` tie-break in
  // platforms/wakatime/parser-api.ts). Fail fast at the write boundary instead. INSERT-only on
  // purpose: the guard polices new writes, so any legacy bare-date row that
  // predates it stays updatable rather than being locked out of repair.
  ensureTrigger(
    db,
    "events_timestamp_iso",
    `CREATE TRIGGER events_timestamp_iso BEFORE INSERT ON events
      WHEN (NEW.timestamp IS NOT NULL AND NEW.timestamp NOT GLOB '${ISO_TIMESTAMP_GLOB}')
        OR (NEW.end_timestamp IS NOT NULL AND NEW.end_timestamp NOT GLOB '${ISO_TIMESTAMP_GLOB}')
    BEGIN
      SELECT CASE
        WHEN NEW.timestamp IS NOT NULL AND NEW.timestamp NOT GLOB '${ISO_TIMESTAMP_GLOB}'
          THEN RAISE(ABORT, 'events.timestamp must be a full ISO datetime (e.g. 2026-05-04T00:00:00Z), not a bare date — bare dates are silently excluded from the day-view range query')
        ELSE RAISE(ABORT, 'events.end_timestamp must be a full ISO datetime (e.g. 2026-05-04T00:00:00Z), not a bare date — keep it ISO so lexicographic time comparisons stay correct')
      END;
    END`
  );

  // Guard: conversation events (messages/SMS/MMS/calls that carry a title) must
  // have a non-empty source_account. A NULL account defeats the
  // UNIQUE(source, source_id, source_account) dedup — SQLite treats NULLs as
  // distinct, so a parser that dropped the account would re-insert the same
  // message on every run without tripping the constraint — and an empty account
  // splits one thread across separate conversation_summaries rows. Fail fast at
  // the write boundary. INSERT-only, like events_timestamp_iso above: no caller
  // updates source_account/type on existing rows, so an UPDATE guard would only
  // add complexity to forbid a mutation nothing performs.
  ensureTrigger(
    db,
    "events_conversation_source_account_bi",
    `CREATE TRIGGER events_conversation_source_account_bi BEFORE INSERT ON events
      WHEN ${conversationEventEligibilityClause("NEW.")}
        AND (NEW.source_account IS NULL OR TRIM(NEW.source_account) = '')
    BEGIN
      SELECT RAISE(ABORT, 'conversation events require a non-empty source_account');
    END`
  );

  // Guard: conversation events must carry a conversation_id, so no parser can
  // silently regress to title-keyed grouping (which collapses same-title
  // threads). Every conversation source derives the id at insert via
  // extractConversationId() on the object it persists as raw_data. INSERT-only
  // like the guards above; existing NULL rows are frozen by the summaries
  // migration or stay readable through raw title fallback on stale dev DBs.
  ensureTrigger(
    db,
    "events_conversation_id_bi",
    `CREATE TRIGGER events_conversation_id_bi BEFORE INSERT ON events
      WHEN ${conversationEventEligibilityClause("NEW.")}
        AND NEW.conversation_id IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'conversation events require a conversation_id — derive it with extractConversationId() from the persisted raw_data (src/db/conversation-id.ts)');
    END`
  );

  initFileCheckpoints(db);
  ensureTrigger(db, "file_import_checkpoints_deleted_event", `
    CREATE TRIGGER file_import_checkpoints_deleted_event AFTER DELETE ON events
    WHEN OLD.source IN (${CHECKPOINT_SOURCES.map(source => `'${source}'`).join(", ")})
    BEGIN
      DELETE FROM file_import_checkpoints WHERE source = OLD.source
        AND account = COALESCE(OLD.source_account, '');
      INSERT INTO file_import_epochs (source, account, epoch)
        VALUES (OLD.source, COALESCE(OLD.source_account, ''), 1)
        ON CONFLICT (source, account) DO UPDATE SET epoch = epoch + 1;
    END
  `);

  // Contacts table - for linking people across platforms
  db.exec(`
    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      display_name TEXT NOT NULL,
      notes TEXT,
      hidden INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Migration: add date_of_birth to contacts
  try { db.exec(`ALTER TABLE contacts ADD COLUMN date_of_birth TEXT`); } catch { /* already exists */ }

  // Migration: add is_self to contacts (marks the contact representing the user)
  try { db.exec(`ALTER TABLE contacts ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0`); } catch { /* already exists */ }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_is_self ON contacts(is_self) WHERE is_self = 1`);

  // Contact memories - AI-stored facts about contacts
  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contact_memories_contact ON contact_memories(contact_id)`);

  // Contact aliases - links platform-specific names/usernames to contacts
  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      alias TEXT NOT NULL,
      source TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(alias, source)
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_contact_aliases_alias ON contact_aliases(alias)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_contact_aliases_contact ON contact_aliases(contact_id)`);

  // Cache table for precomputed stats (contact event counts, etc.)
  db.exec(`
    CREATE TABLE IF NOT EXISTS cache (
      key TEXT PRIMARY KEY,
      value JSON NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Places table - lookup for Google place IDs to names
  db.exec(`
    CREATE TABLE IF NOT EXISTS places (
      place_id TEXT PRIMARY KEY,
      name TEXT,
      address TEXT,
      lat REAL,
      lng REAL,
      source TEXT NOT NULL DEFAULT 'extracted',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_places_lat ON places(lat) WHERE name IS NOT NULL");

  // Skipped aliases - permanently hide suggestions without linking to a contact
  // DEPRECATED: Use identities.skipped instead. Kept for migration.
  db.exec(`
    CREATE TABLE IF NOT EXISTS skipped_aliases (
      alias TEXT NOT NULL,
      source TEXT NOT NULL,
      skipped_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (alias, source)
    )
  `);

  // Contact match suggestions - fuzzy matching results for review
  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_match_suggestions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alias_a TEXT NOT NULL,
      source_a TEXT,
      alias_b TEXT NOT NULL,
      source_b TEXT,
      score REAL NOT NULL,
      match_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT,
      UNIQUE(alias_a, source_a, alias_b, source_b)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_match_suggestions_status ON contact_match_suggestions(status)`);

  // Platform identities - unified identity tracking across platforms
  // Replaces contact_aliases and skipped_aliases functionality
  db.exec(`
    CREATE TABLE IF NOT EXISTS identities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,           -- 'discord', 'live', 'phone', etc.
      platform_id TEXT NOT NULL,        -- Platform-specific ID
      display_name TEXT,                -- Most recent display name (from imports)
      username TEXT,                    -- Username if different from display_name
      contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
      skipped INTEGER NOT NULL DEFAULT 0,  -- 1 = user dismissed from suggestions
      avatar_url TEXT,                          -- Profile photo/avatar URL
      event_count INTEGER NOT NULL DEFAULT 0,  -- Denormalized count from event_people
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(platform, platform_id)
    )
  `);
  // Migration: add avatar_url column if missing (older DBs don't have it)
  try {
    db.exec(`ALTER TABLE identities ADD COLUMN avatar_url TEXT`);
  } catch {
    // Column already exists
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_identities_lookup ON identities(platform, platform_id)`);
  // Platform-agnostic lookup by platform_id alone (e.g. resolving a bare snowflake
  // ID without knowing which platform it belongs to). The composite index above
  // can't service `WHERE platform_id = ?` because platform_id is the trailing column.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_identities_platform_id ON identities(platform_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_identities_contact ON identities(contact_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_identities_display_name ON identities(display_name)`);
  // Partial index for fast unlinked identity queries sorted by event count
  db.exec(`CREATE INDEX IF NOT EXISTS idx_identities_unlinked ON identities(event_count DESC) WHERE contact_id IS NULL AND skipped = 0`);
  // Migration: add avatar_url column if missing
  try {
    db.exec(`ALTER TABLE identities ADD COLUMN avatar_url TEXT`);
  } catch {
    // Column already exists
  }

  // Migration: add normalized_name column for fast name-matching queries
  try {
    db.exec(`ALTER TABLE identities ADD COLUMN normalized_name TEXT`);
  } catch {
    // Column already exists
  }
  // Backfill normalized_name for existing rows (idempotent: only updates NULLs)
  db.exec(`
    UPDATE identities SET normalized_name = ${NORMALIZE_NAME_EXPR('identities')}
    WHERE normalized_name IS NULL
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_identities_normalized_name ON identities(normalized_name) WHERE normalized_name IS NOT NULL`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identity_id INTEGER NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
      observed_at TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      storage_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_contact_photos_identity ON contact_photos(identity_id, id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_contact_photos_hash ON contact_photos(content_hash)");

  // Event people index - denormalized from events.people JSON for fast lookups
  // Includes timestamp for efficient sorting when querying by person
  // is_sender tracks whether this person is people[0] (the sender/originator)
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_people (
      event_id INTEGER NOT NULL,
      person TEXT NOT NULL,
      source TEXT NOT NULL,
      timestamp TEXT,
      is_sender INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (event_id, person)
    )
  `);
  // Migration: add timestamp column if missing (older DBs don't have it)
  try {
    db.exec(`ALTER TABLE event_people ADD COLUMN timestamp TEXT`);
  } catch {
    // Column already exists
  }
  // Migration: add is_sender column if missing (older DBs don't have it)
  try {
    db.exec(`ALTER TABLE event_people ADD COLUMN is_sender INTEGER NOT NULL DEFAULT 0`);
  } catch {
    // Column already exists
  }
  // Index for fast person lookup with timestamp sorting
  db.exec(`CREATE INDEX IF NOT EXISTS idx_event_people_person_ts ON event_people(person, source, timestamp DESC)`);
  createEventPeoplePageIndex(db);
  db.exec(`DROP INDEX IF EXISTS idx_event_people_person_only_ts`);
  // Index for sender-filtered queries (contact's direct events vs just mentioned)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_event_people_sender_ts ON event_people(person, is_sender, timestamp DESC)`);

  // event_people triggers - drop and recreate to ensure latest definitions
  // (IF NOT EXISTS would skip updates to existing triggers)
  ensureEventPeopleTriggers(db);

  db.exec("CREATE INDEX IF NOT EXISTS idx_contacts_hidden ON contacts(hidden)");
  // Probe just call events in each recording's time window, even on a busy message day.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_call_times ON events(timestamp) WHERE ${callTypeClause()}`);
  const numberless = (app: "phone" | "whatsapp") => `source = 'call-recordings' AND json_valid(raw_data)
    AND json_extract(raw_data, '$.app') = '${app}' AND json_extract(raw_data, '$.number') IS NULL`;
  db.exec(`CREATE INDEX IF NOT EXISTS idx_numberless_phone ON events(source, timestamp) WHERE ${numberless("phone")}`);
  const pad = `(${RING_SLACK_MS} + 1000 * json_extract(r.raw_data, '$.start_precision_s'))`;
  // Privacy follows every possible caller, even when ambiguity prevents a link.
  // Keep these associations out of event_people and contact activity counts.
  const visibility = `CREATE VIEW hidden_recording_contacts AS
    SELECT r.id AS event_id, c.id AS contact_id
    FROM (
      SELECT id, timestamp, end_timestamp, raw_data, 0 AS whatsapp FROM events WHERE ${numberless("phone")}
      UNION ALL
      SELECT id, timestamp, end_timestamp, raw_data, 1 AS whatsapp FROM events WHERE ${numberless("whatsapp")}
    ) r CROSS JOIN events candidate CROSS JOIN event_people ep
    CROSS JOIN identities i CROSS JOIN contacts c
    WHERE ${callTypeClause("candidate.")}
      AND (candidate.source = 'whatsapp') = r.whatsapp
      AND candidate.timestamp BETWEEN
        strftime('%Y-%m-%dT%H:%M:%fZ', r.timestamp, '-' || ((${MAX_LEAD_MS + MAX_OFFSET_MS} + ${pad}) / 1000.0) || ' seconds')
        AND strftime('%Y-%m-%dT%H:%M:%fZ', r.end_timestamp, '+' || ((${MAX_OFFSET_MS} + ${pad}) / 1000.0) || ' seconds')
      AND candidate.duration_ms IS NOT 0
      AND NOT (candidate.source = 'discord' AND candidate.source_account IS NOT NULL
        AND json_type(candidate.raw_data, '$.call.participants') IS 'array'
        AND candidate.source_account NOT IN (SELECT value FROM json_each(candidate.raw_data, '$.call.participants') WHERE type = 'text'))
      AND round(unixepoch(candidate.timestamp, 'subsec') * 1000) <= round(unixepoch(r.end_timestamp, 'subsec') * 1000) + ${pad}
      AND round(coalesce(unixepoch(candidate.end_timestamp, 'subsec') * 1000,
        unixepoch(candidate.timestamp, 'subsec') * 1000 + candidate.duration_ms,
        CASE WHEN candidate.source = 'discord' THEN unixepoch(json_extract(candidate.raw_data, '$.call.ended_timestamp'), 'subsec') * 1000 END,
        unixepoch(candidate.timestamp, 'subsec') * 1000)) >= round(unixepoch(r.timestamp, 'subsec') * 1000) - ${pad}
      AND ep.event_id = candidate.id
      AND i.platform = substr(ep.person, 1, instr(ep.person, ':') - 1)
      AND i.platform_id = substr(ep.person, instr(ep.person, ':') + 1)
      AND c.id = i.contact_id AND c.hidden = 1`;
  const previous = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='view' AND name='hidden_recording_contacts'").get();
  if (!previous || normalizeSql(previous.sql) !== normalizeSql(visibility)) {
    db.exec("DROP VIEW IF EXISTS hidden_recording_contacts");
    db.exec(visibility);
  }

  const messagesView = `CREATE VIEW messages AS
WITH m AS (
 SELECT e.*, CASE
  WHEN source='phone' AND type NOT IN ('sms:sent','sms:received','mms:sent','mms:received') THEN NULL
  WHEN source='linkedin' AND NOT coalesce(length(raw_data->>'$.FROM'),0) THEN NULL
  WHEN source='reddit' AND coalesce(trim(replace(raw_data->>'$.from','reddit:',''), char(9)||char(10)||char(13)||' '),'') IN ('','u/','/u/','r/','/r/') THEN NULL
  ELSE people->>'$[0]' END AS sender
 FROM events e WHERE source IN (${[...SOCIAL_SOURCES, "reddit"].map((id) => `'${id}'`).join(", ")})
 AND (type LIKE '%message%' OR substr(type,1,4) IN ('sms:','mms:','rcs:')) AND type NOT LIKE '%:call'
)
SELECT m.id,m.source,m.source_account,m.source_id,m.type,m.timestamp,m.conversation_id,m.title,m.content,
 sender AS sender_key,coalesce(c.display_name,i.display_name,i.username,sender) AS sender_name,
 c.is_self,CASE WHEN source='discord' AND json_type(raw_data,'$.author.id') IS NOT NULL
 THEN coalesce(raw_data->>'$.author.bot',0) END AS is_bot,
 CASE WHEN type LIKE 'message:guild%' THEN 'server_channel' WHEN type LIKE 'message:dm%' THEN 'dm'
 WHEN type LIKE 'message:group%' THEN 'group' WHEN source='facebook' THEN CASE raw_data->>'$.conversation.thread_type'
 WHEN 'RegularGroup' THEN 'group' WHEN 'Regular' THEN 'dm' END
 WHEN source='google-chat' AND raw_data->>'$.group' IS NOT NULL THEN 'group'
 WHEN source='google-chat' AND raw_data->>'$.dm_with' IS NOT NULL THEN 'dm' END AS kind,
 CASE WHEN source='discord' THEN raw_data->>'$._channel.guild_id' END AS server_id,
 CASE WHEN source='discord' THEN raw_data->>'$._channel.guild_name' END AS server,
 CASE WHEN source='discord' THEN raw_data->>'$._channel.name' END AS channel,
 CASE WHEN json_type(raw_data,'$.reactions')='array' THEN CASE
   WHEN source='discord' THEN (
     SELECT coalesce(sum(j.value->>'$.count'),0) FROM json_each(raw_data,'$.reactions') j
     WHERE j.type='object' AND json_type(j.value,'$.emoji.name')='text'
       AND json_type(j.value,'$.count') IN ('integer','real') AND j.value->>'$.count' > 0
       AND j.value->>'$.count' <= 1.7976931348623157e308
   )
   WHEN source IN ('facebook','instagram') THEN (
     SELECT count(*) FROM json_each(raw_data,'$.reactions') WHERE type='object'
   )
   WHEN source='whatsapp' THEN (
     SELECT count(*) FROM json_each(raw_data,'$.reactions') WHERE type='text' AND trim(value)<>''
   )
   WHEN source='google-messages' THEN (
     SELECT coalesce(sum(CASE j.type WHEN 'text' THEN 1 WHEN 'object'
       THEN max(1,coalesce(json_array_length(j.value,'$.participant_ids'),0)) END),0)
     FROM json_each(raw_data,'$.reactions') j
   )
 END END AS reaction_count,
 CASE WHEN source='discord' AND raw_data->>'$.type'=19 AND type NOT LIKE '%:forward'
   AND (json_type(raw_data,'$.message_reference.type') IS NULL OR
     (json_type(raw_data,'$.message_reference.type') IN ('integer','real') AND raw_data->>'$.message_reference.type'=0))
   AND json_type(raw_data,'$.message_reference.message_id')='text'
   AND length(CAST(raw_data->>'$.message_reference.message_id' AS BLOB))=length(raw_data->>'$.message_reference.message_id')
   AND raw_data->>'$.message_reference.message_id' <> ''
   AND raw_data->>'$.message_reference.message_id' NOT GLOB '*[^0-9]*'
 THEN raw_data->>'$.message_reference.message_id' END AS reply_to_source_id
FROM m LEFT JOIN identities i ON i.platform=substr(sender,1,instr(sender,':')-1)
 AND i.platform_id=substr(sender,instr(sender,':')+1) LEFT JOIN contacts c ON c.id=i.contact_id`;
  const view = db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='messages'").get() as { sql: string } | null;
  if (!view || normalizeSql(view.sql) !== normalizeSql(messagesView)) {
    db.exec("DROP VIEW IF EXISTS messages");
    db.exec(messagesView);
  }

  // Attachments table - for media files associated with events
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      source_id TEXT,                   -- Original ID from source (e.g., filename in ZIP)
      content_hash TEXT,                -- SHA-256 for deduplication
      filename TEXT,
      mime_type TEXT,
      file_size INTEGER,
      width INTEGER,
      height INTEGER,
      duration_ms INTEGER,
      storage_path TEXT,                -- Relative to media root
      original_uri TEXT,                -- Original path (e.g., path in ZIP file)
      status TEXT NOT NULL DEFAULT 'pending',  -- pending/stored/failed/unrecoverable
      thumbhash TEXT,                         -- Base64 ThumbHash for LQIP placeholders
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(event_id, source_id)
    )
  `);

  // Migration: add thumbhash column if missing (older DBs don't have it)
  try {
    db.exec(`ALTER TABLE attachments ADD COLUMN thumbhash TEXT`);
  } catch {
    // Column already exists
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_attachments_event ON attachments(event_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_attachments_hash ON attachments(content_hash) WHERE content_hash IS NOT NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_attachments_status ON attachments(status)`);
  // Maps a served storage_path back to its content_hash for restoring a missing
  // local file from the remote backend (read-through cache).
  db.exec(`CREATE INDEX IF NOT EXISTS idx_attachments_storage_path ON attachments(storage_path) WHERE storage_path IS NOT NULL`);
  // Partial index for efficient thumbhash processing queries
  db.exec(`CREATE INDEX IF NOT EXISTS idx_attachments_needs_thumbhash ON attachments(id) WHERE status = 'stored' AND storage_path IS NOT NULL AND mime_type LIKE 'image/%' AND thumbhash IS NULL`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS attachment_descriptions (
      content_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      duration_ms INTEGER,
      PRIMARY KEY (content_hash, model)
    )
  `);

  // Migration: record how long description generation took on older databases.
  try {
    db.exec(`ALTER TABLE attachment_descriptions ADD COLUMN duration_ms INTEGER`);
  } catch {
    // Column already exists
  }

  // Images a model could not describe, and when it may try each one again.
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachment_description_attempts (
      content_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('missing', 'failed')),
      reason TEXT NOT NULL,
      next_attempt_at TEXT NOT NULL,
      PRIMARY KEY (content_hash, model)
    )
  `);

  // Folder changes can arrive without a new message. Keep the original event snapshots intact.
  db.exec(`
    CREATE TABLE IF NOT EXISTS google_messages_folders (
      source_account TEXT NOT NULL,
      native_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      PRIMARY KEY (source_account, native_id)
    ) WITHOUT ROWID
  `);

  // Discord custom emoji - globally shared resource keyed by Discord snowflake.
  // Distinct from `attachments` because emoji are reused across thousands of
  // messages/reactions and survive message deletion.
  // `animated` is tri-state: NULL=unknown (probe gif-first), 0=known static,
  // 1=known animated. Distinguishing unknown from known-static avoids wasting
  // a CDN round-trip on every static emoji during backfill.
  db.exec(`
    CREATE TABLE IF NOT EXISTS discord_emojis (
      emoji_id      TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      animated      INTEGER,
      ext           TEXT,
      content_hash  TEXT,
      storage_path  TEXT,
      file_size     INTEGER,
      status        TEXT NOT NULL DEFAULT 'pending',
      first_seen    TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen     TEXT NOT NULL DEFAULT (datetime('now')),
      fetched_at    TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_discord_emojis_pending ON discord_emojis(emoji_id) WHERE status = 'pending'`);

  // Discord guild emoji inventory - current and previously seen custom emoji
  // for each guild. This is separate from `discord_emojis`: that table caches
  // image bytes globally by emoji ID, while this table records guild ownership
  // and uploader metadata from the guild emoji listing endpoint.
  db.exec(`
    CREATE TABLE IF NOT EXISTS discord_guild_emojis (
      guild_id             TEXT NOT NULL,
      emoji_id             TEXT NOT NULL,
      name                 TEXT NOT NULL,
      animated             INTEGER NOT NULL DEFAULT 0,
      available            INTEGER,
      managed              INTEGER,
      require_colons       INTEGER,
      uploader_id          TEXT,
      uploader_username    TEXT,
      uploader_display_name TEXT,
      uploader_avatar_url  TEXT,
      raw_data             JSON NOT NULL,
      first_seen           TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen            TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_at           TEXT,
      PRIMARY KEY (guild_id, emoji_id)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_discord_guild_emojis_guild ON discord_guild_emojis(guild_id) WHERE deleted_at IS NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_discord_guild_emojis_uploader ON discord_guild_emojis(guild_id, uploader_id) WHERE deleted_at IS NULL`);

  // Discord guild metadata - one row per guild, keyed by snowflake. Captured
  // from fetchGuild during sync so the UI can show the server's real icon
  // instead of an acronym placeholder. `icon` is the icon hash (null when the
  // guild has no icon); the image itself is served from Discord's CDN.
  db.exec(`
    CREATE TABLE IF NOT EXISTS discord_guilds (
      guild_id   TEXT PRIMARY KEY,
      icon       TEXT,
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Discord reaction observations - snapshots of reaction counts at each
  // re-fetch tier ('initial' plus the TIERS in src/platforms/discord/tier-rescan.ts).
  // Used to measure reaction latency and tune the tier intervals. Only
  // populated when total_count > 0. Rows from retired tiers (e.g. '30d') are
  // kept as historical data.
  db.exec(`
    CREATE TABLE IF NOT EXISTS discord_reaction_observations (
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      tier TEXT NOT NULL,                  -- 'initial' | tier name from TIERS
      observed_at TEXT NOT NULL,           -- ISO 8601
      age_ms INTEGER NOT NULL,             -- observed_at - message_timestamp
      total_count INTEGER NOT NULL,
      emoji_counts JSON NOT NULL,          -- {"👍": 3, "❤️": 1}
      PRIMARY KEY (event_id, tier)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_discord_reaction_obs_tier ON discord_reaction_observations(tier, observed_at)`);

  // Spotify playlist follower observations - time series of a playlist's public
  // follower count (the "saves"/likes number shown in the Spotify UI). Polled by
  // the spotify-playlists sync source. This is a gauge sampled over time, not a
  // discrete timeline event, so it lives in its own table (like
  // discord_reaction_observations) rather than polluting `events`/FTS.
  // One row per playlist per day; intra-day re-syncs upsert the latest reading.
  db.exec(`
    CREATE TABLE IF NOT EXISTS spotify_playlist_observations (
      playlist_id    TEXT NOT NULL,               -- Spotify playlist ID
      observed_date  TEXT NOT NULL,               -- YYYY-MM-DD (one row per playlist per day)
      observed_at    TEXT NOT NULL,               -- ISO 8601 timestamp of the kept reading
      follower_count INTEGER NOT NULL,            -- followers.total (= public "saves"/likes count)
      name           TEXT,                        -- playlist name at observation time
      origin         TEXT NOT NULL DEFAULT 'api', -- 'api' (synced) | 'seed' (manual backfill)
      raw_data       JSON,                        -- API response or seed row
      PRIMARY KEY (playlist_id, observed_date)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_playlist_obs_date ON spotify_playlist_observations(observed_date)`);

  // Per-playlist metadata that isn't a time series. `created_at` is a
  // best-effort creation date: Spotify's API exposes no creation field, so the
  // spotify-playlists sync derives it from the earliest track `added_at`.
  db.exec(`
    CREATE TABLE IF NOT EXISTS spotify_playlist_meta (
      playlist_id  TEXT PRIMARY KEY,  -- Spotify playlist ID
      created_at   TEXT,              -- ISO 8601: earliest track added_at; NULL = unknown
      checked_at   TEXT NOT NULL      -- ISO 8601: when created_at was last computed
    )
  `);
  // Every WhatsApp LID ↔ number pair each account's databases have shown,
  // kept because a later database can drop or contradict one.
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_lid_map (
      source_account TEXT NOT NULL,
      lid_jid TEXT NOT NULL,
      phone_jid TEXT NOT NULL,
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (source_account, lid_jid, phone_jid)
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_backup_state (
      source_account TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      chats TEXT NOT NULL,
      disappearing_keys TEXT NOT NULL
    )
  `);
  ensureCallTranscripts(db);
  ensureDiscordAttachmentRetryIndex(db);
}

function ensureCallTranscripts(db: Database): void {
  // One row per recording transcript version; see
  // src/platforms/call-recordings/transcribe/store.ts for its life cycle.
  db.exec(`
    CREATE TABLE IF NOT EXISTS call_transcripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL,
      audio_sha256 TEXT NOT NULL,
      engine TEXT NOT NULL,
      settings JSON NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('sending', 'done', 'failed', 'interrupted')),
      credits_estimate INTEGER NOT NULL,
      requested_at TEXT NOT NULL,
      sent_at TEXT,
      finished_at TEXT,
      error TEXT,
      response JSON,
      is_current INTEGER NOT NULL DEFAULT 1
    )
  `);
  // Local speaker names and turn corrections stay separate from the response.
  const transcriptColumns = db.prepare("SELECT name FROM pragma_table_info('call_transcripts')").all() as { name: string }[];
  if (!transcriptColumns.some((column) => column.name === "speaker_names")) db.exec(`ALTER TABLE call_transcripts ADD COLUMN speaker_names JSON`);
  if (!transcriptColumns.some((column) => column.name === "turn_speakers")) db.exec(`ALTER TABLE call_transcripts ADD COLUMN turn_speakers JSON`);
  // When the owner set the run aside as a new version, keeping the current transcript.
  if (!transcriptColumns.some((column) => column.name === "dismissed_at")) db.exec(`ALTER TABLE call_transcripts ADD COLUMN dismissed_at TEXT`);
  // When the owner last chose another run over this one while it was current.
  if (!transcriptColumns.some((column) => column.name === "replaced_at")) db.exec(`ALTER TABLE call_transcripts ADD COLUMN replaced_at TEXT`);
  // How the audio was prepared before it was sent (Preparation in transcribe/audio.ts). Runs made
  // before it was recorded all sent the original audio, which the default says.
  if (!transcriptColumns.some((column) => column.name === "preparation")) {
    db.exec(`ALTER TABLE call_transcripts ADD COLUMN preparation JSON NOT NULL DEFAULT '{"audio":"original"}'`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_call_transcripts_event ON call_transcripts(event_id, id)`);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_call_transcripts_one_live
    ON call_transcripts(event_id) WHERE is_current = 1 AND status IN ('sending', 'done')
  `);
  // A new version is made beside the current transcript, so this, not the index above, keeps a call to one run in flight.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_call_transcripts_one_sending ON call_transcripts(event_id) WHERE status = 'sending'`);
}

/**
 * Live events whose embedded text (source, type, title, content,
 * location_name) changed after they were inserted, one row each, latest
 * change last. The
 * embeddings indexer, which walks new events by id, re-embeds these
 * (src/embeddings/indexer.ts). AUTOINCREMENT keeps seq from being reused when
 * an event's row is replaced by its next change, so a reader's watermark
 * never hides one; the trigger only deletes and inserts, so the conflict
 * policy of the UPDATE that fires it cannot skip the insert.
 */
function ensureEventTextChanges(db: Database): void {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_text_changes'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_text_changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_event_text_changes_event_id ON event_text_changes(event_id);
  `);
  // Speaker names were written into call transcripts before changes were
  // recorded here, so their embeddings may hold the old text: re-check them once.
  if (!exists) {
    db.exec(`INSERT INTO event_text_changes (event_id)
      SELECT id FROM events WHERE source = 'call-recordings' AND content IS NOT NULL AND content != '' ORDER BY id`);
  }
  ensureTrigger(
    db,
    "events_text_changed",
    `CREATE TRIGGER events_text_changed AFTER UPDATE OF source, type, title, content, location_name ON events
      WHEN OLD.source IS NOT NEW.source OR OLD.type IS NOT NEW.type OR OLD.title IS NOT NEW.title
        OR OLD.content IS NOT NEW.content OR OLD.location_name IS NOT NEW.location_name
    BEGIN
      DELETE FROM event_text_changes WHERE event_id = NEW.id;
      INSERT INTO event_text_changes (event_id) VALUES (NEW.id);
    END`
  );
  // A deleted event's row goes with it, so the table holds at most one row per live event.
  ensureTrigger(
    db,
    "events_text_changes_ad",
    `CREATE TRIGGER events_text_changes_ad AFTER DELETE ON events BEGIN
      DELETE FROM event_text_changes WHERE event_id = OLD.id;
    END`
  );
}

function ensureEventTypeCounts(db: Database): void {
  // Keep only unfiltered totals here. Visibility depends on contact mappings
  // and overlapping calls, either of which can change without an event write.
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_type_counts (
      source TEXT NOT NULL,
      type TEXT NOT NULL,
      event_count INTEGER NOT NULL CHECK (event_count > 0),
      PRIMARY KEY (source, type)
    ) WITHOUT ROWID
  `);
  if (!db.prepare("SELECT 1 FROM event_type_counts LIMIT 1").get()) {
    db.exec(`
      INSERT INTO event_type_counts (source, type, event_count)
      SELECT source, type, COUNT(*) FROM events GROUP BY source, type
    `);
  }

  const add = `
    INSERT INTO event_type_counts (source, type, event_count) VALUES (NEW.source, NEW.type, 1)
    ON CONFLICT(source, type) DO UPDATE SET event_count = event_count + 1;`;
  const remove = `
    DELETE FROM event_type_counts WHERE source = OLD.source AND type = OLD.type AND event_count = 1;
    UPDATE event_type_counts SET event_count = event_count - 1 WHERE source = OLD.source AND type = OLD.type;`;
  ensureTrigger(db, "event_type_counts_ai", `CREATE TRIGGER event_type_counts_ai AFTER INSERT ON events BEGIN ${add} END`);
  ensureTrigger(db, "event_type_counts_ad", `CREATE TRIGGER event_type_counts_ad AFTER DELETE ON events BEGIN ${remove} END`);
  ensureTrigger(db, "event_type_counts_au", `CREATE TRIGGER event_type_counts_au AFTER UPDATE OF source, type ON events
    WHEN OLD.source IS NOT NEW.source OR OLD.type IS NOT NEW.type
    BEGIN ${remove} ${add} END`);
}

function ensureEventDaySources(db: Database): void {
  db.transaction(() => {
    // Four-month calendar windows can span hundreds of thousands of events on a
    // large database. Keep the endpoint's small day/source result current at the
    // write boundary so each request only scans the requested summary rows.
    db.exec(`
      CREATE TABLE IF NOT EXISTS event_day_sources (
        range_day TEXT NOT NULL,
        day TEXT NOT NULL,
        source TEXT NOT NULL,
        event_count INTEGER NOT NULL CHECK (event_count > 0),
        location_count INTEGER NOT NULL CHECK (
          location_count >= 0 AND location_count <= event_count
        ),
        PRIMARY KEY (range_day, day, source)
      ) WITHOUT ROWID
    `);
    ensureEventDaySourceTriggers(db);
    ensureEventDaySourcesBackfilled(db);
  }).immediate();
}

function ensureEventDaySourcesBackfilled(db: Database): void {
  const existing = db.prepare("SELECT 1 FROM event_day_sources LIMIT 1").get();
  if (existing) return;

  const datedEvent = db
    .prepare(
      `SELECT 1 FROM events
       WHERE timestamp GLOB '${ISO_TIMESTAMP_GLOB}'
         AND date(timestamp) IS NOT NULL
       LIMIT 1`,
    )
    .get();
  if (!datedEvent) return;

  db.exec(`
    INSERT INTO event_day_sources (
      range_day, day, source, event_count, location_count
    )
    SELECT
      substr(timestamp, 1, 10),
      date(timestamp),
      source,
      COUNT(*),
      COUNT(location_name)
    FROM events
    WHERE timestamp GLOB '${ISO_TIMESTAMP_GLOB}'
      AND date(timestamp) IS NOT NULL
    GROUP BY substr(timestamp, 1, 10), date(timestamp), source
  `);
}

function ensureEventDaySourceTriggers(db: Database): void {
  ensureTrigger(
    db,
    "event_day_sources_ai",
    `CREATE TRIGGER event_day_sources_ai AFTER INSERT ON events
      WHEN NEW.timestamp GLOB '${ISO_TIMESTAMP_GLOB}'
        AND date(NEW.timestamp) IS NOT NULL
    BEGIN
      INSERT INTO event_day_sources (
        range_day, day, source, event_count, location_count
      )
      VALUES (
        substr(NEW.timestamp, 1, 10),
        date(NEW.timestamp),
        NEW.source,
        1,
        CASE WHEN NEW.location_name IS NOT NULL THEN 1 ELSE 0 END
      )
      ON CONFLICT(range_day, day, source) DO UPDATE SET
        event_count = event_day_sources.event_count + 1,
        location_count = event_day_sources.location_count + excluded.location_count;
    END`,
  );

  ensureTrigger(
    db,
    "event_day_sources_ad",
    `CREATE TRIGGER event_day_sources_ad AFTER DELETE ON events
      WHEN OLD.timestamp GLOB '${ISO_TIMESTAMP_GLOB}'
        AND date(OLD.timestamp) IS NOT NULL
    BEGIN
      DELETE FROM event_day_sources
      WHERE range_day = substr(OLD.timestamp, 1, 10)
        AND day = date(OLD.timestamp)
        AND source = OLD.source
        AND event_count = 1;
      UPDATE event_day_sources
      SET
        event_count = event_count - 1,
        location_count = location_count
          - CASE WHEN OLD.location_name IS NOT NULL THEN 1 ELSE 0 END
      WHERE range_day = substr(OLD.timestamp, 1, 10)
        AND day = date(OLD.timestamp)
        AND source = OLD.source;
    END`,
  );

  ensureTrigger(
    db,
    "event_day_sources_au",
    `CREATE TRIGGER event_day_sources_au
      AFTER UPDATE OF timestamp, source, location_name ON events
      WHEN OLD.timestamp IS NOT NEW.timestamp
        OR OLD.source IS NOT NEW.source
        OR OLD.location_name IS NOT NEW.location_name
    BEGIN
      DELETE FROM event_day_sources
      WHERE range_day = substr(OLD.timestamp, 1, 10)
        AND day = date(OLD.timestamp)
        AND source = OLD.source
        AND event_count = 1;
      UPDATE event_day_sources
      SET
        event_count = event_count - 1,
        location_count = location_count
          - CASE WHEN OLD.location_name IS NOT NULL THEN 1 ELSE 0 END
      WHERE range_day = substr(OLD.timestamp, 1, 10)
        AND day = date(OLD.timestamp)
        AND source = OLD.source;

      INSERT INTO event_day_sources (
        range_day, day, source, event_count, location_count
      )
      SELECT
        substr(NEW.timestamp, 1, 10),
        date(NEW.timestamp),
        NEW.source,
        1,
        CASE WHEN NEW.location_name IS NOT NULL THEN 1 ELSE 0 END
      WHERE NEW.timestamp GLOB '${ISO_TIMESTAMP_GLOB}'
        AND date(NEW.timestamp) IS NOT NULL
      ON CONFLICT(range_day, day, source) DO UPDATE SET
        event_count = event_day_sources.event_count + 1,
        location_count = event_day_sources.location_count + excluded.location_count;
    END`,
  );
}

const CONVERSATION_EVENT_CONDITION = conversationEventEligibilityClause();
const SOURCE_ACCOUNT_NULL_KEY = "null:";
const SOURCE_ACCOUNT_VALUE_PREFIX = "value:";
const SOURCE_ACCOUNT_KEY_SQL = `CASE WHEN source_account IS NULL THEN '${SOURCE_ACCOUNT_NULL_KEY}' ELSE '${SOURCE_ACCOUNT_VALUE_PREFIX}' || source_account END`;

export function conversationSourceAccountKey(sourceAccount: string | null): string {
  return sourceAccount === null ? SOURCE_ACCOUNT_NULL_KEY : `${SOURCE_ACCOUNT_VALUE_PREFIX}${sourceAccount}`;
}

function sourceAccountKeySql(alias: string): string {
  return `CASE WHEN ${alias}.source_account IS NULL THEN '${SOURCE_ACCOUNT_NULL_KEY}' ELSE '${SOURCE_ACCOUNT_VALUE_PREFIX}' || ${alias}.source_account END`;
}

function migrateConversationSummariesToConversationIds(db: Database): void {
  const oldSchema = db
    .prepare("SELECT 1 FROM pragma_table_info('conversation_summaries') WHERE name = 'key_kind'")
    .get();
  if (!oldSchema) return;

  db.transaction(() => {
    db.exec(`DROP TRIGGER IF EXISTS conversation_summaries_ai`);
    db.exec(`DROP TRIGGER IF EXISTS conversation_summaries_ad`);
    db.exec(`DROP TRIGGER IF EXISTS conversation_summaries_au`);
    db.exec(`
      UPDATE events
      SET conversation_id = 'legacy:' || title
      WHERE conversation_id IS NULL
        AND ${CONVERSATION_EVENT_CONDITION}
    `);
    db.exec(`DROP TABLE IF EXISTS conversation_summary_titles`);
    db.exec(`DROP TABLE IF EXISTS conversation_summaries`);
  })();
}

export function rebuildConversationSummaries(db: Database): void {
  db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS temp.conversation_summary_eligible`);
    db.exec(`
      CREATE TEMP TABLE conversation_summary_eligible AS
      SELECT
        id,
        source,
        source_account,
        ${SOURCE_ACCOUNT_KEY_SQL} AS source_account_key,
        conversation_id,
        title,
        timestamp
      FROM events
      WHERE ${CONVERSATION_EVENT_CONDITION}
        AND conversation_id IS NOT NULL
    `);
    db.exec(`
      CREATE INDEX temp.idx_conversation_summary_eligible_group_latest
      ON conversation_summary_eligible(source, source_account_key, conversation_id, timestamp DESC, id DESC)
    `);
    db.exec(`
      CREATE INDEX temp.idx_conversation_summary_eligible_group_title
      ON conversation_summary_eligible(source, source_account_key, conversation_id, title)
    `);

    db.exec(`DELETE FROM conversation_summary_titles`);
    db.exec(`DELETE FROM conversation_summaries`);
    db.exec(`
      INSERT INTO conversation_summaries (
        source, source_account, source_account_key, conversation_id,
        title, message_count, first_message, last_message,
        latest_title_timestamp, latest_title_event_id, updated_at
      )
      WITH grouped AS (
        SELECT
          source,
          source_account,
          ${SOURCE_ACCOUNT_KEY_SQL} AS source_account_key,
          conversation_id,
          COUNT(*) AS message_count,
          MIN(timestamp) AS first_message,
          MAX(timestamp) AS last_message
        FROM conversation_summary_eligible
        GROUP BY source, source_account, source_account_key, conversation_id
      ),
      latest AS (
        SELECT id, source, source_account_key, conversation_id, title, timestamp
        FROM (
          SELECT
            id,
            source,
            source_account_key,
            conversation_id,
            title,
            timestamp,
            row_number() OVER (
              PARTITION BY source, source_account_key, conversation_id
              ORDER BY timestamp DESC, id DESC
            ) AS rank
          FROM conversation_summary_eligible
        )
        WHERE rank = 1
      )
      SELECT
        g.source, g.source_account, g.source_account_key, g.conversation_id,
        latest.title,
        g.message_count,
        g.first_message,
        g.last_message,
        latest.timestamp,
        latest.id,
        datetime('now')
      FROM grouped g
      JOIN latest
        ON latest.source = g.source
       AND latest.source_account_key = g.source_account_key
       AND latest.conversation_id = g.conversation_id
    `);
    db.exec(`
      INSERT INTO conversation_summary_titles (
        source, source_account_key, conversation_id, title,
        first_seen, last_seen, message_count
      )
      SELECT
        source,
        ${SOURCE_ACCOUNT_KEY_SQL} AS source_account_key,
        conversation_id,
        title,
        MIN(timestamp),
        MAX(timestamp),
        COUNT(*)
      FROM conversation_summary_eligible
      GROUP BY source, source_account_key, conversation_id, title
    `);
    db.exec(`DROP TABLE temp.conversation_summary_eligible`);
  })();
}

function ensureConversationSummariesBackfilled(db: Database): void {
  const summary = db.prepare("SELECT COUNT(*) AS count FROM conversation_summaries").get() as { count: number };
  const titles = db.prepare("SELECT COUNT(*) AS count FROM conversation_summary_titles").get() as { count: number };
  if (summary.count > 0 && titles.count > 0) return;

  const eligible = db.prepare(`SELECT 1 FROM events WHERE ${CONVERSATION_EVENT_CONDITION} AND conversation_id IS NOT NULL LIMIT 1`).get();
  if (!eligible) return;

  rebuildConversationSummaries(db);
}

/**
 * Every events column the conversation summary triggers and
 * rebuildConversationSummaries() read. The update trigger fires only when one
 * of these changes, so a raw_data-only rewrite costs nothing here.
 */
export const CONVERSATION_SUMMARY_EVENT_COLUMNS = [
  "id",
  "source",
  "source_account",
  "conversation_id",
  "type",
  "title",
  "timestamp",
] as const;

type SummaryProbeScope = "conversation" | "title";

// Eligible events of `ref`'s conversation (and, for a title row, `ref`'s title).
// In the delete path `ref` is OLD, so this is the table as it stands after the
// write, without OLD's contribution. The conversation variant probes
// idx_events_conversation_id and the title variant
// idx_events_conversation_titles; both are ordered by timestamp.
function summaryRemainingEvents(scope: SummaryProbeScope, ref: string): string {
  const eventCondition = `${CONVERSATION_EVENT_CONDITION.replace(/\btype\b/g, "e.type").replace(/\btitle\b/g, "e.title")} AND e.conversation_id IS NOT NULL`;
  return `
    FROM events e
    WHERE ${eventCondition}
      AND e.source = ${ref}.source
      AND e.source_account IS ${ref}.source_account
      AND e.conversation_id = ${ref}.conversation_id${scope === "title" ? ` AND e.title = ${ref}.title` : ""}`;
}

/**
 * The scalar subquery the summary triggers use to re-read a first or last
 * timestamp after removing the event that held it. Exported so tests can check
 * its query plan stays an ordered index probe.
 */
export function conversationSummaryBoundTimestampSql(scope: SummaryProbeScope, direction: "ASC" | "DESC", ref = "OLD"): string {
  return `(
    SELECT e.timestamp ${summaryRemainingEvents(scope, ref)}
      AND e.timestamp IS NOT NULL
    ORDER BY e.timestamp ${direction}
    LIMIT 1
  )`;
}

/**
 * The triggers maintain both summary tables incrementally: an insert adds the
 * row's contribution, a delete removes it, and an update removes OLD then adds
 * NEW. Removing a row only re-reads events when that row held a bound (first or
 * last timestamp, or the latest titled event), and each re-read is an ordered
 * index probe, so bulk renames, deletes and re-imports stay linear.
 */
function ensureConversationSummaryTriggers(db: Database): void {
  const eligible = (ref: "NEW" | "OLD") => `(${conversationEventEligibilityClause(`${ref}.`)} AND ${ref}.conversation_id IS NOT NULL)`;
  const summaryKey = (ref: "NEW" | "OLD") => `
    source = ${ref}.source
    AND source_account_key = ${sourceAccountKeySql(ref)}
    AND conversation_id = ${ref}.conversation_id`;
  const remainingEvents = (scope: SummaryProbeScope) => summaryRemainingEvents(scope, "OLD");
  const boundTimestamp = (scope: SummaryProbeScope, direction: "ASC" | "DESC") => conversationSummaryBoundTimestampSql(scope, direction);
  // Same ordering as rebuildConversationSummaries(): timestamp DESC (NULLs
  // last), then id DESC.
  const isNewerThanLatest = (current: string) => `(
    (${current}.latest_title_timestamp IS NULL AND excluded.latest_title_timestamp IS NOT NULL)
    OR excluded.latest_title_timestamp > ${current}.latest_title_timestamp
    OR (excluded.latest_title_timestamp IS ${current}.latest_title_timestamp
      AND excluded.latest_title_event_id > ${current}.latest_title_event_id)
  )`;

  const addNew = `
    INSERT INTO conversation_summaries (
      source, source_account, source_account_key, conversation_id,
      title, message_count, first_message, last_message,
      latest_title_timestamp, latest_title_event_id, updated_at
    )
    SELECT
      NEW.source,
      NEW.source_account,
      ${sourceAccountKeySql("NEW")},
      NEW.conversation_id,
      NEW.title,
      1,
      NEW.timestamp,
      NEW.timestamp,
      NEW.timestamp,
      NEW.id,
      datetime('now')
    WHERE ${eligible("NEW")}
    ON CONFLICT(source, source_account_key, conversation_id) DO UPDATE SET
      title = CASE WHEN ${isNewerThanLatest("conversation_summaries")} THEN excluded.title ELSE conversation_summaries.title END,
      message_count = conversation_summaries.message_count + 1,
      first_message = CASE
        WHEN conversation_summaries.first_message IS NULL THEN excluded.first_message
        WHEN excluded.first_message IS NULL THEN conversation_summaries.first_message
        WHEN excluded.first_message < conversation_summaries.first_message THEN excluded.first_message
        ELSE conversation_summaries.first_message
      END,
      last_message = CASE
        WHEN conversation_summaries.last_message IS NULL THEN excluded.last_message
        WHEN excluded.last_message IS NULL THEN conversation_summaries.last_message
        WHEN excluded.last_message > conversation_summaries.last_message THEN excluded.last_message
        ELSE conversation_summaries.last_message
      END,
      latest_title_timestamp = CASE WHEN ${isNewerThanLatest("conversation_summaries")} THEN excluded.latest_title_timestamp ELSE conversation_summaries.latest_title_timestamp END,
      latest_title_event_id = CASE WHEN ${isNewerThanLatest("conversation_summaries")} THEN excluded.latest_title_event_id ELSE conversation_summaries.latest_title_event_id END,
      updated_at = datetime('now');

    INSERT INTO conversation_summary_titles (
      source, source_account_key, conversation_id, title,
      first_seen, last_seen, message_count
    )
    SELECT
      NEW.source,
      ${sourceAccountKeySql("NEW")},
      NEW.conversation_id,
      NEW.title,
      NEW.timestamp,
      NEW.timestamp,
      1
    WHERE ${eligible("NEW")}
    ON CONFLICT(source, source_account_key, conversation_id, title) DO UPDATE SET
      first_seen = CASE
        WHEN conversation_summary_titles.first_seen IS NULL THEN excluded.first_seen
        WHEN excluded.first_seen IS NULL THEN conversation_summary_titles.first_seen
        WHEN excluded.first_seen < conversation_summary_titles.first_seen THEN excluded.first_seen
        ELSE conversation_summary_titles.first_seen
      END,
      last_seen = CASE
        WHEN conversation_summary_titles.last_seen IS NULL THEN excluded.last_seen
        WHEN excluded.last_seen IS NULL THEN conversation_summary_titles.last_seen
        WHEN excluded.last_seen > conversation_summary_titles.last_seen THEN excluded.last_seen
        ELSE conversation_summary_titles.last_seen
      END,
      message_count = conversation_summary_titles.message_count + 1;
  `;

  const oldTitleKey = `${summaryKey("OLD")} AND title = OLD.title`;
  const removeOld = `
    UPDATE conversation_summary_titles
    SET message_count = message_count - 1
    WHERE ${oldTitleKey} AND ${eligible("OLD")};

    DELETE FROM conversation_summary_titles
    WHERE ${oldTitleKey} AND message_count <= 0;

    UPDATE conversation_summary_titles
    SET
      first_seen = ${boundTimestamp("title", "ASC")},
      last_seen = ${boundTimestamp("title", "DESC")}
    WHERE ${oldTitleKey} AND ${eligible("OLD")}
      AND (first_seen = OLD.timestamp OR last_seen = OLD.timestamp);

    UPDATE conversation_summaries
    SET message_count = message_count - 1, updated_at = datetime('now')
    WHERE ${summaryKey("OLD")} AND ${eligible("OLD")};

    DELETE FROM conversation_summaries
    WHERE ${summaryKey("OLD")} AND message_count <= 0;

    UPDATE conversation_summaries
    SET
      first_message = ${boundTimestamp("conversation", "ASC")},
      last_message = ${boundTimestamp("conversation", "DESC")}
    WHERE ${summaryKey("OLD")} AND ${eligible("OLD")}
      AND (first_message = OLD.timestamp OR last_message = OLD.timestamp);

    UPDATE conversation_summaries
    SET (title, latest_title_timestamp, latest_title_event_id) = (
      SELECT e.title, e.timestamp, e.id ${remainingEvents("conversation")}
      ORDER BY e.timestamp DESC, e.id DESC
      LIMIT 1
    )
    WHERE ${summaryKey("OLD")} AND ${eligible("OLD")}
      AND latest_title_event_id = OLD.id;
  `;

  // The update trigger compares values rather than using `UPDATE OF <columns>`:
  // SQLite matches that list by name, so a write through `rowid` (an alias of
  // `id`) would skip it.
  const summaryColumnChanged = CONVERSATION_SUMMARY_EVENT_COLUMNS.map((col) => `OLD.${col} IS NOT NEW.${col}`).join(" OR ");
  ensureTrigger(db, "conversation_summaries_ai", `CREATE TRIGGER conversation_summaries_ai AFTER INSERT ON events WHEN ${eligible("NEW")} BEGIN ${addNew} END`);
  ensureTrigger(db, "conversation_summaries_ad", `CREATE TRIGGER conversation_summaries_ad AFTER DELETE ON events WHEN ${eligible("OLD")} BEGIN ${removeOld} END`);
  ensureTrigger(
    db,
    "conversation_summaries_au",
    `CREATE TRIGGER conversation_summaries_au AFTER UPDATE ON events WHEN (${eligible("OLD")} OR ${eligible("NEW")}) AND (${summaryColumnChanged}) BEGIN ${removeOld} ${addNew} END`,
  );
}

// Per-conversation metadata for coding-agent conversations, keyed like
// conversation_summaries. `project` comes from the conversation's earliest
// event (by timestamp, id) that carries one, recorded as `project_event_id`,
// so listing and filtering by project never parse raw_data at read time.
function ensureCodingAgentConversations(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coding_agent_conversations (
      source TEXT NOT NULL,
      source_account_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      project TEXT,
      project_event_id INTEGER,
      PRIMARY KEY (source, source_account_key, conversation_id)
    )
  `);
  ensureIndex(
    db,
    "idx_coding_agent_conversations_project",
    `CREATE INDEX idx_coding_agent_conversations_project ON coding_agent_conversations(project)`,
  );

  const eligible = (ref: string) =>
    `${ref}.source IN (${CODING_AGENT_SOURCES_SQL}) AND ${conversationEventEligibilityClause(`${ref}.`)} AND ${ref}.conversation_id IS NOT NULL`;
  const keyMatches = (ref: string, table = "coding_agent_conversations") =>
    `${table}.source = ${ref}.source AND ${table}.source_account_key = ${sourceAccountKeySql(ref)} AND ${table}.conversation_id = ${ref}.conversation_id`;
  // (project, event id) of the earliest event in `ref`'s conversation that
  // carries a project; no row when none does.
  const earliestProject = (ref: string) => `
    SELECT project, id FROM (
      SELECT e.id, e.timestamp, ${codingAgentProjectSql("e")} AS project
      FROM events e
      WHERE e.source = ${ref}.source
        AND e.source_account IS ${ref}.source_account
        AND e.conversation_id = ${ref}.conversation_id
        AND ${conversationTypeClause("e.")}
        AND e.title IS NOT NULL
    )
    WHERE project IS NOT NULL
    ORDER BY timestamp, id
    LIMIT 1`;
  // Recompute `ref`'s conversation from its events, only when `ref` was the
  // event its project came from; any other event cannot displace an earlier
  // anchor by disappearing or changing.
  const recomputeIfAnchor = (ref: "OLD") => `
    UPDATE coding_agent_conversations
    SET (project, project_event_id) = (${earliestProject(ref)})
    WHERE ${keyMatches(ref)} AND project_event_id = ${ref}.id;
  `;
  // An event only displaces the current project when it carries one and sorts
  // earlier, so writes cost one parse of the new event.
  const applyEvent = (ref: "NEW", guard: string) => `
    INSERT INTO coding_agent_conversations (source, source_account_key, conversation_id, project, project_event_id)
    SELECT ${ref}.source, ${sourceAccountKeySql(ref)}, ${ref}.conversation_id, project, CASE WHEN project IS NOT NULL THEN ${ref}.id END
    FROM (SELECT ${codingAgentProjectSql(ref)} AS project)
    WHERE ${guard}
    ON CONFLICT(source, source_account_key, conversation_id) DO UPDATE SET
      (project, project_event_id) = (
        SELECT excluded.project, excluded.project_event_id
        WHERE excluded.project IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM events current
          WHERE current.id = coding_agent_conversations.project_event_id
            AND (current.timestamp < ${ref}.timestamp
              OR (current.timestamp IS ${ref}.timestamp AND current.id < ${ref}.id)
              OR (current.timestamp IS NULL AND ${ref}.timestamp IS NOT NULL))
        )
        UNION ALL
        SELECT coding_agent_conversations.project, coding_agent_conversations.project_event_id
        LIMIT 1
      );
  `;
  ensureTrigger(db, "coding_agent_conversations_ai", `CREATE TRIGGER coding_agent_conversations_ai AFTER INSERT ON events WHEN ${eligible("NEW")} BEGIN ${applyEvent("NEW", "true")} END`);
  ensureTrigger(db, "coding_agent_conversations_au", `CREATE TRIGGER coding_agent_conversations_au AFTER UPDATE OF source, source_account, conversation_id, type, title, raw_data, timestamp ON events WHEN ${eligible("OLD")} OR ${eligible("NEW")} BEGIN
    ${recomputeIfAnchor("OLD")}
    ${applyEvent("NEW", eligible("NEW"))}
  END`);
  ensureTrigger(db, "coding_agent_conversations_ad", `CREATE TRIGGER coding_agent_conversations_ad AFTER DELETE ON events WHEN ${eligible("OLD")} BEGIN ${recomputeIfAnchor("OLD")} END`);

  // Backfill any conversation without a row (a new table, or events written
  // while these triggers were absent).
  db.exec(`
    INSERT OR IGNORE INTO coding_agent_conversations (source, source_account_key, conversation_id, project, project_event_id)
    SELECT source, source_account_key, conversation_id,
      (SELECT ${codingAgentProjectSql("pe")} FROM events pe WHERE pe.id = anchor_id),
      anchor_id
    FROM (
      SELECT cs.source, cs.source_account_key, cs.conversation_id,
        (SELECT id FROM (${earliestProject("cs")})) AS anchor_id
      FROM conversation_summaries cs
      WHERE cs.source IN (${CODING_AGENT_SOURCES_SQL})
        AND NOT EXISTS (SELECT 1 FROM coding_agent_conversations cac WHERE ${keyMatches("cs", "cac")})
    )
  `);
}

export function dropEventPeopleTriggers(db: Database): void {
  db.exec(`DROP TRIGGER IF EXISTS events_people_ai`);
  db.exec(`DROP TRIGGER IF EXISTS events_people_au`); // old combined trigger, replaced by split
  db.exec(`DROP TRIGGER IF EXISTS events_people_au_delete`);
  db.exec(`DROP TRIGGER IF EXISTS events_people_au_insert`);
  db.exec(`DROP TRIGGER IF EXISTS events_people_ad`);
  // Identity triggers (event_count + normalized_name)
  db.exec(`DROP TRIGGER IF EXISTS event_people_identity_ai`);
  db.exec(`DROP TRIGGER IF EXISTS event_people_identity_ad`);
  db.exec(`DROP TRIGGER IF EXISTS identities_ai_event_count`);
  db.exec(`DROP TRIGGER IF EXISTS identities_ai_normalized_name`);
  db.exec(`DROP TRIGGER IF EXISTS identities_au_normalized_name`);
}

const listedPerson = (entry: string) => `${entry}.value IS NOT NULL AND ${entry}.value != ''`;

/**
 * SQL over an event row: whether it indexes everyone its people array lists. A
 * group message indexes only its sender, people[0]; who belongs to the group is
 * a property of the conversation, not of each message.
 *
 * A group message is in a conversation, lists more than two distinct, non-empty
 * people, and its raw_data doesn't record the export's participant list as one
 * or two people. Facebook and Instagram prepend each sender to that list, so a
 * one-to-one chat with a renamed or deactivated account lists three names.
 *
 * The CASE runs cheapest first: most events are decided before the distinct
 * count (which stops at three) or the parse of raw_data.
 */
export function eventIndexesEveryone(event: string): string {
  const participants = `${event}.raw_data, '$.conversation.participants'`;
  return `CASE
      WHEN ${event}.conversation_id IS NULL OR json_array_length(${event}.people) <= 2 THEN 1
      WHEN (SELECT COUNT(*) FROM (SELECT DISTINCT q.value FROM json_each(${event}.people) q WHERE ${listedPerson("q")} LIMIT 3)) <= 2 THEN 1
      WHEN NOT json_valid(${event}.raw_data) THEN 0
      WHEN json_type(${participants}) = 'array' THEN json_array_length(${participants}) BETWEEN 1 AND 2
      ELSE 0
    END`;
}

/**
 * The event_people rows for the events in `events`, a FROM item aliased e with
 * id, source, timestamp, people, conversation_id and raw_data: the sender of
 * every event, then everyone else for events that index everyone. Two branches
 * keep the event-level decision once per event rather than once per person.
 * Insert with OR IGNORE: a sender listed again later keeps its sender row. A
 * scalar people value has a NULL key, so it lands in the second branch.
 */
export function eventPeopleRowsSql(events: string): string {
  const row = (isSender: number) => `SELECT e.id AS event_id, p.value AS person, e.source AS source, e.timestamp AS timestamp, ${isSender} AS is_sender
    FROM ${events}, json_each(e.people) p`;
  return `${row(1)}
    WHERE e.people IS NOT NULL AND p.key = 0 AND ${listedPerson("p")}
    UNION ALL
    ${row(0)}
    WHERE e.people IS NOT NULL AND ${eventIndexesEveryone("e")} AND p.key IS NOT 0 AND ${listedPerson("p")}`;
}

// The trigger's NEW row as a FROM item for eventPeopleRowsSql.
const NEW_EVENT = `(SELECT NEW.id AS id, NEW.source AS source, NEW.timestamp AS timestamp, NEW.people AS people,
      NEW.conversation_id AS conversation_id, NEW.raw_data AS raw_data) e`;

// Trigger SQL definitions for event_people (used by ensureEventPeopleTriggers)
const EVENT_PEOPLE_TRIGGERS = {
  events_people_ai: `CREATE TRIGGER events_people_ai AFTER INSERT ON events
    WHEN NEW.people IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO event_people (event_id, person, source, timestamp, is_sender)
      ${eventPeopleRowsSql(NEW_EVENT)};
    END`,
  events_people_au_delete: `CREATE TRIGGER events_people_au_delete BEFORE UPDATE ON events
    BEGIN
      DELETE FROM event_people WHERE event_id = OLD.id;
    END`,
  events_people_au_insert: `CREATE TRIGGER events_people_au_insert AFTER UPDATE ON events
    WHEN NEW.people IS NOT NULL
    BEGIN
      INSERT OR IGNORE INTO event_people (event_id, person, source, timestamp, is_sender)
      ${eventPeopleRowsSql(NEW_EVENT)};
    END`,
  events_people_ad: `CREATE TRIGGER events_people_ad AFTER DELETE ON events
    BEGIN
      DELETE FROM event_people WHERE event_id = OLD.id;
    END`,
  // Triggers to maintain identities.event_count when event_people changes
  event_people_identity_ai: `CREATE TRIGGER event_people_identity_ai AFTER INSERT ON event_people
    BEGIN
      UPDATE identities
      SET event_count = event_count + 1
      WHERE instr(NEW.person, ':') > 0
        AND platform = substr(NEW.person, 1, instr(NEW.person, ':') - 1)
        AND platform_id = substr(NEW.person, instr(NEW.person, ':') + 1);
    END`,
  event_people_identity_ad: `CREATE TRIGGER event_people_identity_ad AFTER DELETE ON event_people
    BEGIN
      UPDATE identities
      SET event_count = MAX(0, event_count - 1)
      WHERE instr(OLD.person, ':') > 0
        AND platform = substr(OLD.person, 1, instr(OLD.person, ':') - 1)
        AND platform_id = substr(OLD.person, instr(OLD.person, ':') + 1);
    END`,
};

// Trigger to initialize event_count when a new identity is created
// This handles identities created after event_people already has matching rows
const IDENTITY_TRIGGERS = {
  identities_ai_event_count: `CREATE TRIGGER identities_ai_event_count AFTER INSERT ON identities
    BEGIN
      UPDATE identities
      SET event_count = (
        SELECT COUNT(*) FROM event_people
        WHERE person = (NEW.platform || ':' || NEW.platform_id)
      )
      WHERE id = NEW.id;
    END`,
  // Maintain normalized_name on INSERT (when not already set by the INSERT statement)
  identities_ai_normalized_name: `CREATE TRIGGER identities_ai_normalized_name AFTER INSERT ON identities
    WHEN NEW.normalized_name IS NULL
    BEGIN
      UPDATE identities
      SET normalized_name = ${NORMALIZE_NAME_EXPR('NEW')}
      WHERE id = NEW.id;
    END`,
  // Maintain normalized_name on UPDATE of name-related columns
  identities_au_normalized_name: `CREATE TRIGGER identities_au_normalized_name AFTER UPDATE OF display_name, username, platform_id ON identities
    BEGIN
      UPDATE identities
      SET normalized_name = ${NORMALIZE_NAME_EXPR('NEW')}
      WHERE id = NEW.id;
    END`,
};

export function createEventPeopleTriggers(db: Database): void {
  // Unconditionally create all triggers (used after dropEventPeopleTriggers for rebuilds)
  for (const sql of Object.values(EVENT_PEOPLE_TRIGGERS)) {
    db.exec(sql);
  }
  for (const sql of Object.values(IDENTITY_TRIGGERS)) {
    db.exec(sql);
  }
}

export function ensureEventPeopleTriggers(db: Database): void {
  // Drop old combined trigger if it exists (migration from old schema)
  db.exec(`DROP TRIGGER IF EXISTS events_people_au`);

  // Conditionally create/update triggers only if they differ from expected
  for (const [name, sql] of Object.entries(EVENT_PEOPLE_TRIGGERS)) {
    ensureTrigger(db, name, sql);
  }
  for (const [name, sql] of Object.entries(IDENTITY_TRIGGERS)) {
    ensureTrigger(db, name, sql);
  }
}

export interface TimelineEvent {
  id: number;
  source: string;
  source_id: string | null;
  source_account: string | null;
  type: string;
  timestamp: string | null;
  end_timestamp: string | null;
  duration_ms: number | null;
  title: string | null;
  content: string | null;
  latitude: number | null;
  longitude: number | null;
  location_name: string | null;
  people: string | null;
  tags: string | null;
  raw_data: string;
  imported_at: string;
  import_batch: string | null;
  conversation_id: string | null;
  source_deleted_observed_at: string | null;
  // Count of captured earlier versions (event_versions rows); only populated
  // by conversation queries.
  version_count?: number;
}

export interface Contact {
  id: number;
  display_name: string;
  notes: string | null;
  date_of_birth: string | null;
  hidden: number; // 0 = visible, 1 = hidden
  is_self: number; // 1 = this contact is the user (at most one)
  created_at: string;
  updated_at: string;
}

export interface ContactMemory {
  id: number;
  contact_id: number;
  content: string;
  created_at: string;
}

export interface ContactAlias {
  id: number;
  contact_id: number;
  alias: string;
  source: string | null; // null = matches any source
  created_at: string;
}

export interface SkippedAlias {
  alias: string;
  source: string;
  skipped_at: string;
}

export interface Identity {
  id: number;
  platform: string;
  platform_id: string;
  display_name: string | null;
  username: string | null;
  contact_id: number | null;
  skipped: number; // 0 = not skipped, 1 = skipped
  event_count: number; // Denormalized count from event_people
  first_seen: string;
  last_seen: string;
  avatar_url: string | null;
}

export interface Attachment {
  id: number;
  event_id: number;
  source: string;
  source_id: string | null;
  content_hash: string | null;
  filename: string | null;
  mime_type: string | null;
  file_size: number | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  storage_path: string | null;
  original_uri: string | null;
  status: AttachmentStatus;
  thumbhash: string | null;
  created_at: string;
}

export interface AttachmentDescription {
  content_hash: string;
  model: string;
  description: string;
  created_at: string;
}

export interface DiscordEmoji {
  emoji_id: string;
  name: string;
  /** null=unknown, 0=known static, 1=known animated. */
  animated: number | null;
  ext: string | null;
  content_hash: string | null;
  storage_path: string | null;
  file_size: number | null;
  status: "pending" | "stored" | "tombstoned";
  first_seen: string;
  last_seen: string;
  fetched_at: string | null;
}

export interface DiscordGuildEmoji {
  guild_id: string;
  emoji_id: string;
  name: string;
  animated: number;
  available: number | null;
  managed: number | null;
  require_colons: number | null;
  uploader_id: string | null;
  uploader_username: string | null;
  uploader_display_name: string | null;
  uploader_avatar_url: string | null;
  raw_data: string;
  first_seen: string;
  last_seen: string;
  deleted_at: string | null;
}

export interface Place {
  place_id: string;
  name: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  source: string;
  created_at: string;
}

export interface ContactMatchSuggestion {
  id: number;
  alias_a: string;
  source_a: string | null;
  alias_b: string;
  source_b: string | null;
  score: number;
  match_type: string;
  status: "pending" | "accepted" | "rejected";
  created_at: string;
  reviewed_at: string | null;
}
