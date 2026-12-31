// History, per-event fanout, unbounded caches, and retained operational history.
// Configuration tables (one row per source/setting) are deliberately absent.
const FTS_TABLES = ["events_fts", "events_fts_stemmed"];

export const LARGE_TABLES = new Set([
  "events", "event_versions", "event_people", "event_text_changes", "attachments", "attachment_descriptions",
  "attachment_description_attempts",
  ...FTS_TABLES.flatMap(table => [table, ...["data", "idx", "docsize"].map(suffix => `${table}_${suffix}`)]),
  "file_import_checkpoints", "conversation_summaries", "conversation_summary_titles",
  "superseded_conversations", "coding_agent_conversations", "event_day_sources",
  "contacts", "contact_aliases", "contact_memories", "contact_photos", "identities", "places",
  "skipped_aliases", "contact_match_suggestions", "cache", "discord_emojis", "discord_guild_emojis",
  "discord_guilds", "discord_reaction_observations", "discord_attachment_retry_pending",
  "jellyfin_activity_evidence", "jellyfin_artwork", "spotify_playlist_observations", "spotify_playlist_meta", "spotify_resources",
  "google_messages_folders", "google_health_routes", "comma_drive_routes", "recording_waveforms", "day_summaries", "journal_sessions", "sync_log", "processed_files", "jobs",
  "mcp_sessions", "mcp_tool_calls", "mcp_feedback", "eval_cases", "eval_queries", "eval_expectations",
  "eval_judgements",
]);

export const SMALL_TABLES: Record<string, string> = {
  event_type_counts: "One row per source and event type.",
  render_sweep_state: "One row per render-sweep source.",
  file_import_epochs: "One row per importing source/account.",
  sync_sources: "One row per registered sync source.",
  inbox_sources: "One row per inbox source the owner has set up.",
  app_settings: "One row per application setting.",
  upload_tokens: "One row per operator-issued upload token.",
  "mcp_tokens": "One row per operator-issued MCP token.",
  mcp_checkpoints: "One row per checkpoint name used in the last CHECKPOINT_IDLE_DAYS (src/mcp/updates.ts); older ones are deleted.",
  music_exclusions: "One row per track, album, artist or playlist the owner leaves out of the Music page's top lists.",
  scheduler_state: "One row per scheduled source.",
  sync_state: "One row per sync source.",
  call_transcripts: "One embedded transcript per viewed Pixel recording plus manually requested Scribe runs.",
  whatsapp_backup_state: "One disappearing-message policy per WhatsApp backup account.",
  whatsapp_lid_map: "One row per WhatsApp contact the phone has mapped from a LID to a number, per account.",
  scribe_vocabulary: "Hand-written lists, one per topic or recurring conversation.",
  memory_notes: "Bounded by MEMORY_LIMITS in src/db/memory-notes.ts: live notes plus kept previous versions.",
  ...Object.fromEntries(FTS_TABLES.map(table => [`${table}_config`, "FTS configuration, not document history."])),
};

export function validateTablePolicy(tables: Set<string>): void {
  for (const name of LARGE_TABLES) {
    if (Object.hasOwn(SMALL_TABLES, name)) throw new Error(`Table ${name} is classified as both large and small`);
  }
  for (const name of [...LARGE_TABLES, ...Object.keys(SMALL_TABLES)]) {
    if (!tables.has(name)) throw new Error(`Remove missing table ${name} from query-plans/policy.ts`);
  }
  for (const name of tables) {
    if (!LARGE_TABLES.has(name) && !(Object.hasOwn(SMALL_TABLES, name))) throw new Error(`Classify new table ${name} in query-plans/policy.ts`);
  }
}
