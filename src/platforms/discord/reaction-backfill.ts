import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { type LocalWorkGate, runLocalWork } from "../../jobs/local-work";
import { conversationTypeClause } from "../../db/conversation-types";
import { hiddenEventExclusionClause } from "../../db/events";
import type { Database } from "../../db/sqlite";
import { isThreadType, type ReactionUser, unicodeEmojiVariants } from "./client";
import type { BackfillStats } from "./shared/backfill";
import { TIERS } from "./tier-rescan";

export class BackfillError extends Error {}

export const snowflake = z.string().regex(/^[1-9]\d{0,19}$/);
const authorPage = z.array(z.object({
  id: snowflake,
  username: z.string().min(1),
  global_name: z.string().nullish(),
})).max(100).refine(page => new Set(page.map(user => user.id)).size === page.length);
const reaction = z.object({
  emoji: z.object({ name: z.string().min(1), id: snowflake.nullish() }),
  count: z.number().int().positive(),
});

type Scope = { account: string; guild: string; channels: string[]; before: string; excluded?: string[]; skipThreads?: boolean };
type Candidate = { id: number; channel: string; message: string; slot: number; original: string };
type Request = (url: string, init: RequestInit) => Promise<Response>;

export function backfillCutoff() {
  return new Date(Date.now() - Math.max(...TIERS.map(t => t.durationMs))).toISOString().slice(0, 10);
}

export function plan(db: Database, scope: Scope) {
  if (!z.iso.date().safeParse(scope.before).success || scope.before > backfillCutoff()) {
    throw new BackfillError("Choose a cutoff at least seven days ago.");
  }
  // Materialize only the missing reactions. Don't keep a SQLite read transaction open across requests.
  const rows = db.query<Candidate, [string, string, string, string]>(`
    SELECT e.id, e.conversation_id channel, e.source_id message, r.key slot, r.value original
    FROM events e, json_each(e.raw_data, '$.reactions') r
    WHERE e.source = 'discord' AND e.source_account = ? AND e.timestamp < ?
      AND e.type GLOB 'message:guild*' AND e.source_deleted_observed_at IS NULL
      AND json_valid(e.raw_data) AND e.raw_data ->> '$._channel.guild_id' = ?
      AND e.conversation_id IS NOT NULL AND e.conversation_id IN (SELECT value FROM json_each(?)) AND ${conversationTypeClause("e.")}
      AND ${hiddenEventExclusionClause("e")}
      AND e.raw_data ->> '$._channel.id' = e.conversation_id AND e.raw_data ->> '$.id' = e.source_id
      AND json_type(e.raw_data, '$.reactions') = 'array'
      AND CASE WHEN r.type = 'object' THEN json_type(r.value, '$.users') IS NULL
        AND json_type(r.value, '$.count') = 'integer' AND r.value ->> '$.count' > 0 END
    ORDER BY e.conversation_id, e.id, r.key
  `).all(scope.account, scope.before, scope.guild, JSON.stringify(scope.channels));
  const stats: BackfillStats = {
    channels: new Set(rows.map(r => r.channel)).size, messages: new Set(rows.map(r => r.id)).size, candidates: rows.length,
    saved: 0, changed: 0, unavailable: 0, denied: 0, invalid: 0, raced: 0,
  };
  return { scope, rows, stats };
}

async function retryDelay(response: Response) {
  const limited = response.status === 429;
  if (!limited && response.headers.get("X-RateLimit-Remaining") !== "0") return 0;
  const retry = response.headers.get("Retry-After")?.trim();
  const reset = response.headers.get("X-RateLimit-Reset-After")?.trim();
  const waits = [Number(reset || NaN) * 1000];
  if (retry) waits.push(Number.isFinite(Number(retry)) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - Date.now()));
  if (limited) {
    const result = z.object({ retry_after: z.number().nonnegative() }).safeParse(await response.json().catch(() => null));
    if (result.success) waits.push(result.data.retry_after * 1000);
  }
  const delay = Math.ceil(Math.max(...waits.filter(ms => Number.isFinite(ms) && ms >= 0)));
  if (!Number.isFinite(delay)) {
    if (!limited) return 1000;
    throw new BackfillError("Missing Discord retry interval");
  }
  if (delay > 300_000) throw new BackfillError(`Discord rate limited. Resume after ${Math.ceil(delay / 1000)} seconds.`);
  return Math.max(100, delay);
}

function botApi(token: string, request: Request, sleep: (ms: number) => Promise<void>, signal: AbortSignal) {
  if (!/^[A-Za-z0-9._-]{1,256}$/.test(token)) throw new BackfillError("Enter the bot token without a prefix.");
  let delay = 0;
  return async (path: string) => {
    for (let retry = 0; ; retry++) {
      if (delay) await sleep(delay);
      signal.throwIfAborted();
      const response = await request(`https://discord.com/api/v10/${path}`, {
        headers: { Authorization: `Bot ${token}`, "User-Agent": "DiscordBot (https://github.com/incognitojam/timeline, 1.0)" },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (response.status === 429 && retry < 4) {
        delay = await retryDelay(response);
        continue;
      }
      // An emoji can disappear while the historical message remains accessible.
      if (!response.ok) {
        if (!response.bodyUsed) await response.body?.cancel();
        if (response.status === 401) throw new BackfillError("Discord rejected the bot token. Check or replace it.");
        if (response.status === 403 || response.status === 404 || (response.status === 400 && path.includes("/reactions/"))) return response.status;
        throw new BackfillError(`Discord returned HTTP ${response.status}`);
      }
      try {
        const result: unknown = await response.json();
        delay = await retryDelay(response);
        return result;
      } catch (error) {
        if (error instanceof SyntaxError && path.includes("/reactions/")) return null;
        throw error;
      }
    }
  };
}

export async function checkBotAccess(
  guild: string, token: string, options: { deadline?: number; signal?: AbortSignal; request?: Request } = {},
) {
  const deadline = Math.min(options.deadline ?? Infinity, Date.now() + 15_000);
  const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const get = botApi(token, options.request ?? fetch, ms => {
    if (Date.now() + ms >= deadline) throw new BackfillError(`Discord rate limited. Check again in ${Math.ceil(ms / 1000)} seconds.`);
    return wait(ms, undefined, { signal });
  }, signal);
  try {
    if (deadline <= Date.now()) throw new BackfillError("Bot access check timed out. Check again.");
    const server = await get(`guilds/${snowflake.parse(guild)}`);
    if (server === 403 || server === 404) {
      const app = z.object({ id: snowflake }).parse(await get("applications/@me"));
      return { joined: false, applicationId: app.id } as const;
    }
    z.object({ id: z.literal(guild) }).parse(server);
    return { joined: true } as const;
  } catch (error) {
    if (error instanceof BackfillError) throw error;
    if (timeout.aborted) throw new BackfillError("Bot access check timed out. Check again.");
    throw new BackfillError("Could not verify bot access with Discord. Check again.");
  }
}

async function checkChannel(get: ReturnType<typeof botApi>, channel: string, scope: Scope) {
  const info = await get(`channels/${channel}`);
  if (info === 403) return "denied";
  if (info === 404) return "unavailable";
  const actual = z.object({
    guild_id: snowflake, id: snowflake, parent_id: snowflake.nullish(), type: z.number().int(),
  }).parse(info);
  if (actual.guild_id !== scope.guild || actual.id !== channel) throw new BackfillError("Discord channel scope mismatch");
  if (actual.parent_id && scope.excluded?.includes(actual.parent_id)) return "denied";
  if (isThreadType(actual.type) && (scope.skipThreads || !actual.parent_id)) return "denied";
}

async function authors(get: ReturnType<typeof botApi>, row: Candidate, item: z.infer<typeof reaction>) {
  const { id, name } = item.emoji;
  for (const emoji of id ? [`${name}:${id}`] : unicodeEmojiVariants(name)) {
    const result = await lookupEmoji(get, row, emoji, item.count);
    if (result !== "empty") return result;
  }
  return "unavailable";
}

async function lookupEmoji(get: ReturnType<typeof botApi>, row: Candidate, emoji: string, expected: number) {
  if (emoji === "." || emoji === "..") return "invalid";
  const path = `channels/${row.channel}/messages/${row.message}/reactions/${encodeURIComponent(emoji)}`;
  const users = new Map<string, ReactionUser>();
  let count = 0;
  // Discord has separate lists for normal and burst reactions. One person can appear in both.
  for (const type of [0, 1]) {
    let after = 0n;
    for (;;) {
      const result = await get(`${path}?limit=100&type=${type}${after ? `&after=${after}` : ""}`);
      if (result === 403) return "denied";
      if (result === 400 && !count) return "empty";
      if (result === 400 || result === 404) return "unavailable";
      const parsed = authorPage.safeParse(result);
      if (!parsed.success) return "invalid";
      const page = parsed.data;
      let highest = after;
      for (const user of page) {
        const id = BigInt(user.id);
        if (id <= after) return "invalid";
        if (id > highest) highest = id;
        users.set(user.id, { id: user.id, name: user.global_name || user.username });
      }
      count += page.length;
      if (count > expected) return "changed";
      if (page.length < 100) break;
      after = highest;
    }
  }
  if (count === expected) return [...users.values()];
  return count ? "changed" : "empty";
}

export async function executeBackfill(
  db: Database, { scope, rows, stats }: ReturnType<typeof plan>, token: string, signal: AbortSignal,
  gate?: LocalWorkGate, request: Request = fetch, sleep = (ms: number) => wait(ms, undefined, { signal }),
) {
  const get = botApi(token, request, sleep, signal);
  // Compare the exact slot on the current row. Preserve concurrent edits to unrelated fields.
  const save = db.prepare(`
    UPDATE events AS e SET raw_data = json_set(raw_data, ?, json(?), ?, ?)
    WHERE id = ? AND source = 'discord' AND source_account = ? AND source_id = ? AND conversation_id = ?
      AND type GLOB 'message:guild*' AND source_deleted_observed_at IS NULL AND timestamp < ?
      AND ${hiddenEventExclusionClause("e")}
      AND raw_data ->> '$._channel.guild_id' = ? AND raw_data ->> '$._channel.id' = conversation_id
      AND raw_data ->> '$.id' = source_id AND raw_data -> ? = ?
  `);
  let channel: string | undefined;
  let skip: "denied" | "unavailable" | undefined;
  for (const row of rows) {
    signal.throwIfAborted();
    const item = reaction.safeParse(JSON.parse(row.original));
    if (!item.success || !snowflake.safeParse(row.channel).success || !snowflake.safeParse(row.message).success) {
      stats.invalid++;
      continue;
    }
    if (channel !== row.channel) {
      channel = row.channel;
      skip = await checkChannel(get, channel, scope);
    }
    if (skip) { stats[skip]++; continue; }
    const result = await authors(get, row, item.data);
    if (typeof result === "string") {
      stats[result]++;
      if (result === "denied") skip = result;
      continue;
    }
    signal.throwIfAborted();
    const path = `$.reactions[${row.slot}]`;
    const saved = await runLocalWork(gate, signal, () => {
      const { changes } = save.run(`${path}.users`, JSON.stringify(result), `${path}.users_observed_at`, new Date().toISOString(),
        row.id, scope.account, row.message, row.channel, scope.before, scope.guild, path, row.original);
      return changes > 0;
    });
    if (saved) stats.saved++;
    else stats.raced++;
  }
  return stats;
}
