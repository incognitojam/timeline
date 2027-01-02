import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { constants, Database } from "../../db/sqlite";
import { isRecord } from "../../shared/guards";
import { CHANNEL_TYPE, type DiscordChannel, type DiscordChannelRecipient, isThreadType, snowflakeToDate } from "./client";
import { type DiscordApiSyncState, hasNoNewMessages } from "./sync";

export const discordApp = {
  storeRoot: () => process.platform === "darwin"
    ? join(homedir(), "Library/Application Support/discord/phoenix/store")
    : undefined,
};

const FRESH_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const ageOf = (id: string) => Date.now() - snowflakeToDate(id).getTime();
const snowflake = (id: unknown): id is string => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id);

function recipient(value: unknown): value is DiscordChannelRecipient {
  return isRecord(value) && snowflake(value.id) && typeof value.username === "string" && !!value.username &&
    (value.global_name == null || typeof value.global_name === "string");
}

function optionalId(value: unknown) {
  if (value === null || snowflake(value)) return value;
  throw new Error("Unknown Discord ID");
}

function latestId(cached: string | undefined, listed: string | null) {
  return cached && (!listed || cached > listed.padStart(20, "0")) ? BigInt(cached).toString() : listed;
}

function parseChannel(key: string, fields: string, cached?: string): DiscordChannel {
  const [id, type, guildId, parentId, name, lastId, recipients] = JSON.parse(fields) as unknown[];
  const guild = optionalId(guildId);
  const parent = optionalId(parentId);
  const last = optionalId(lastId);
  if (!snowflake(id) || typeof type !== "number" || !Number.isInteger(type) ||
      (name != null && typeof name !== "string")) {
    throw new Error("Unknown channel format");
  }
  const dm = type === CHANNEL_TYPE.DM || type === CHANNEL_TYPE.GROUP_DM;
  if (dm !== (guild == null) || (!dm && !name) || (isThreadType(type) && !parent) ||
      key !== (guild ?? "0").padStart(20, "0") + ":" + id.padStart(20, "0")) {
    throw new Error("Unknown channel scope");
  }
  return {
    id, type, name: name ?? "", guild_id: guild ?? undefined, parent_id: parent,
    last_message_id: latestId(cached, last),
    recipients: Array.isArray(recipients) && recipients.every(recipient) ? recipients : undefined,
  };
}

function readChannels(db: Database) {
  // Only the keys of messages are needed. Their fixed-width suffixes sort by message id.
  const newest = new Map<string, string>();
  let latest = "";
  for (const { k } of db.query<{ k: string }, []>("SELECT k FROM messages ORDER BY k").iterate()) {
    if (!/^\d{20}:\d{20}$/.test(k)) throw new Error("Unknown message key");
    const suffix = k.slice(21);
    if (suffix > latest) latest = suffix;
    newest.set(k.slice(0, 20), suffix);
  }
  const age = latest ? ageOf(latest) : Infinity;
  if (age < 0 || age >= FRESH_MS) return;

  const channels: DiscordChannel[] = [];
  for (const { k, fields } of db.query<{ k: string; fields: string }, []>(`
    SELECT k, json_extract(CAST(v AS TEXT), '$.id', '$.type', '$.guild_id', '$.parent_id',
      '$.name', '$.last_message_id', '$.recipients') AS fields FROM channels`).iterate()) {
    channels.push(parseChannel(k, fields, newest.get(k.slice(21))));
    newest.delete(k.slice(21));
  }
  if (!channels.length) throw new Error("Missing channels");
  // Recent messages in a conversation the app doesn't list: the cache is incomplete.
  for (const id of newest.values()) if (ageOf(id) < DAY_MS) return;
  return channels;
}

type AppListing = { listing: "app"; channels: DiscordChannel[] } | { listing: "api" | "changed"; channels?: undefined };

/** The conversations a pass watches, from the app if its cache can answer for all of them. */
export function appListing(state: DiscordApiSyncState, watches: (channel: DiscordChannel) => boolean): AppListing {
  try {
    const root = discordApp.storeRoot();
    if (!root || !snowflake(state.userId)) return { listing: "api" };
    const path = join(root, state.userId, "cache.sqlite");
    // Both exist while Discord runs. Without them, even a read-only open can create one.
    if (!existsSync(path + "-wal") || !existsSync(path + "-shm")) return { listing: "api" };
    const url = pathToFileURL(path);
    // Read committed WAL entries without writing to Discord's shared memory.
    url.search = "mode=ro&readonly_shm=1";
    using db = new Database(url.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    db.exec(`PRAGMA busy_timeout=100; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;
      SELECT k, v FROM messages LIMIT 0; SELECT k, v FROM channels LIMIT 0;`);
    const version = db.query("PRAGMA user_version").values()[0]?.[0];
    const cache = db.query("SELECT CAST(v AS TEXT) FROM meta WHERE k='cache_version'").values()[0]?.[0];
    if (version !== 10 || cache !== "5") return { listing: "changed" };
    const channels = readChannels(db)?.filter(watches);
    const incomplete = (ch: DiscordChannel) => ch.last_message_id
      // Recipient IDs alone cannot reproduce the API listing’s people and names.
      ? !ch.guild_id && !ch.recipients?.length && !hasNoNewMessages(state, ch.id, ch.last_message_id)
      : !!state.channelCursors[ch.id];
    return channels && !channels.some(incomplete) ? { listing: "app", channels } : { listing: "api" };
  } catch (error) {
    // Do not log errors from another app's private store.
    const unavailable = isRecord(error) && ["SQLITE_CANTOPEN", "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_PERM"].includes(String(error.code));
    return { listing: unavailable ? "api" : "changed" };
  }
}
