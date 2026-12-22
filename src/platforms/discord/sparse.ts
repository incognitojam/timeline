/**
 * Sparse sync for Discord channels
 *
 * Instead of importing all messages, only imports:
 * 1. Messages sent by the user
 * 2. Context around those messages (to capture conversations)
 */

import {
  ChannelUnavailableError,
  checkPage,
  type DiscordClient,
  decrementSnowflake,
  incrementSnowflake,
  MESSAGE_PAGE_SIZE,
  type NormalizedMessage,
  snowflakeToDate,
} from "./client";
import type { ChannelContext } from "./event-converter";
import type { MessageStore } from "./message-store";

// The session gap is also the context window, so only the last session
// in a channel can still be open. Each edge gets at most one page.
const WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

interface Session {
  firstMsgId: string;
  lastMsgId: string;
  lastMsgTime: number;
}

export interface PendingReplies {
  after: string;
  until: number;
  remaining: number;
}

function groupIntoSessions(posts: string[]): Session[] {
  // Snowflakes break ties between posts in the same millisecond.
  const sorted = posts.map(id => BigInt(id)).sort((a, b) => Number(a - b));
  const sessions: Session[] = [];
  for (const snowflake of sorted) {
    const id = String(snowflake);
    const time = snowflakeToDate(id).getTime();
    const current = sessions.at(-1);
    if (current && time - current.lastMsgTime <= WINDOW_MS) {
      current.lastMsgId = id;
      current.lastMsgTime = time;
    } else {
      sessions.push({ firstMsgId: id, lastMsgId: id, lastMsgTime: time });
    }
  }
  return sessions;
}

/** Only the final read needs to drain short pages up to the same limit. */
async function readReplies(
  client: DiscordClient, channelId: string, edge: PendingReplies, replaced = false,
): Promise<{ messages: NormalizedMessage[]; next?: PendingReplies }> {
  // A request started before the deadline can miss replies sent while it was in flight.
  const final = replaced || Date.now() >= edge.until;
  let unavailable = false;
  const stop = () => { unavailable = true; };
  const messages: NormalizedMessage[] = [];
  let after = edge.after;
  for await (const page of client.fetchMessages(channelId, edge.after, { onForbidden: stop, onNotFound: stop })) {
    try {
      await checkPage(client, channelId, after, page, "Discord sparse context");
    } catch (error) {
      if (error instanceof ChannelUnavailableError) return { messages };
      throw error;
    }
    for (const msg of page) {
      if (snowflakeToDate(msg.id).getTime() > edge.until) return { messages };
      messages.push(msg);
      after = msg.id;
      if (messages.length === edge.remaining) return { messages };
    }
    if (!final) break;
  }
  if (unavailable || final) return { messages };
  return { messages, next: { ...edge, after, remaining: edge.remaining - messages.length } };
}

interface SparseGuild {
  guildId: string;
  guildName: string;
  excluded?: string[];
}

async function channelContext(client: DiscordClient, guild: SparseGuild, channelId: string): Promise<ChannelContext | undefined> {
  let unavailable = false;
  const stop = () => { unavailable = true; };
  const channel = await client.getChannel(channelId, { onForbidden: stop, onNotFound: stop });
  if (unavailable || (channel?.parent_id && guild.excluded?.includes(channel.parent_id))) return;
  if (!channel) throw new Error("Failed to load Discord channel for sparse sync");
  return {
    guildId: guild.guildId, guildName: guild.guildName,
    id: channelId, type: channel.type, name: channel.name || "(unknown)", category: "",
  };
}

export async function syncSparseChannel(
  client: DiscordClient,
  store: MessageStore,
  guild: SparseGuild,
  channelId: string,
  posts: string[],
  pending?: PendingReplies,
): Promise<PendingReplies | undefined> {
  if (guild.excluded?.includes(channelId)) return;
  // Quiet channels need no metadata request unless we must check parent exclusions.
  let checked: ChannelContext | undefined;
  if (guild.excluded?.length || posts.length) {
    checked = await channelContext(client, guild, channelId);
    if (!checked) return;
  }
  const previous = pending && await readReplies(client, channelId, pending, posts.length > 0);
  if (!posts.length && !previous?.messages.length) return previous?.next;
  const ctx = checked ?? await channelContext(client, guild, channelId);
  if (!ctx) return;
  if (previous) await store.storeBatch(previous.messages, ctx);
  if (!posts.length) return previous?.next;

  // A new post's context can overlap the previous window, including the post itself.
  const seen = new Set(previous?.messages.map(msg => msg.id));
  const storeContext = async (batch: NormalizedMessage[]) => {
    const fresh = seen.size ? batch.filter(msg => !seen.has(msg.id)) : batch;
    if (fresh.length) await store.storeBatch(fresh, ctx);
  };
  let next: PendingReplies | undefined;
  for (const session of groupIntoSessions(posts)) {
    const before = await client.fetchMessagesBefore(ctx.id, session.firstMsgId, MESSAGE_PAGE_SIZE, WINDOW_MS);
    await storeContext(before);

    for await (const batch of client.fetchMessagesInRange(
      ctx.id, decrementSnowflake(session.firstMsgId), incrementSnowflake(session.lastMsgId),
    )) {
      await storeContext(batch);
    }

    const replies = await readReplies(client, ctx.id, {
      after: session.lastMsgId, until: session.lastMsgTime + WINDOW_MS, remaining: MESSAGE_PAGE_SIZE,
    });
    await storeContext(replies.messages);
    next = replies.next;
  }
  return next;
}
