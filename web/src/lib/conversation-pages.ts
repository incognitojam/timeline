import { SOCIAL_SOURCES } from "@shared/grouping";
import type { QueryClient } from "@tanstack/solid-query";
import { createTimelineEventCursor, fetchConversation, type Attachment, type ConversationParams, type ConversationResponse } from "./api";
import type { MessagePageDelta } from "./createMessageScroller";
import { populateCacheFromParticipants } from "./identities";
import { queryOptions } from "./queries";
import type { TimelineEvent } from "./types";

export type ConversationEvent = TimelineEvent & { attachments?: Attachment[]; recordings?: TimelineEvent[] };

// The scroller reconciles these rows in place. Keep the query cache's snapshots separate.
export function conversationEvents(data: Pick<ConversationResponse, "events" | "attachments" | "callRecordings">): ConversationEvent[] {
  return data.events.map(event => {
    const row: ConversationEvent = { ...event };
    if (event.forwarded_from) row.forwarded_from = { ...event.forwarded_from };
    if (event.replied_to) row.replied_to = { ...event.replied_to };
    const files = data.attachments?.[event.id];
    const recordings = data.callRecordings?.[event.id];
    if (files) row.attachments = files.map(file => ({ ...file }));
    if (recordings) row.recordings = recordings.map(recording => ({ ...recording }));
    return row;
  });
}

const pageSize = 50;

export function conversationPages(client: QueryClient, params: () => Pick<ConversationParams, "source" | "conversationId" | "sourceAccount">) {
  async function loadPage(order: "asc" | "desc", cursor: string, signal?: AbortSignal) {
    const page = { ...params(), limit: pageSize, cursor, order };
    const data = signal
      ? await fetchConversation({ ...page, signal })
      : await client.fetchQuery(queryOptions.conversationPage(page));
    if (!signal?.aborted) populateCacheFromParticipants(data.participants);
    const items = conversationEvents(data);
    if (order === "desc") items.reverse();
    return { items, hasMore: !!data.nextCursor, nextCursor: data.nextCursor };
  }

  async function loadRecent(loaded: ConversationEvent[], hasBefore: boolean, signal: AbortSignal): Promise<MessagePageDelta<ConversationEvent>> {
    const newest = loaded.at(-1);
    const end = newest && createTimelineEventCursor(newest);
    if (!newest || !end) return { items: [], hasMore: false, nextCursor: null };

    // A cursor excludes undated messages. Keep them and the first dated boundary
    // in place, even when a deletion shrinks a focused window below one page.
    let boundary = Math.max(hasBefore ? 0 : -1, loaded.length - pageSize - 1);
    for (let i = Math.max(boundary, 0); i < loaded.length; i++) {
      if (!loaded[i].timestamp) boundary = i + 1;
    }
    if (boundary >= loaded.length - 1) return loadPage("asc", end, signal);
    const cursor = boundary >= 0 ? createTimelineEventCursor(loaded[boundary]) : undefined;
    const data = await fetchConversation({ ...params(), cursor: cursor ?? undefined, limit: pageSize * 2, order: "asc", signal });
    signal.throwIfAborted();

    // A backfill can fill the page before it reaches the previous live edge.
    // Leave the window intact and check only for new arrivals in that case.
    const last = data.events.at(-1);
    if (data.nextCursor && last && (String(last.timestamp) < String(newest.timestamp) ||
      (last.timestamp === newest.timestamp && last.id < newest.id))) {
      return loadPage("asc", end, signal);
    }
    populateCacheFromParticipants(data.participants);
    // An import can correct a message's time and move it into this page.
    const refreshed = new Set(data.events.map(event => event.id));
    return {
      keep: loaded.slice(0, boundary + 1).filter(event => !refreshed.has(event.id)),
      items: conversationEvents(data),
      hasMore: !!data.nextCursor,
      nextCursor: data.nextCursor,
    };
  }

  return {
    loadBefore: (cursor: string) => loadPage("desc", cursor),
    loadAfter: (cursor: string, signal?: AbortSignal) => loadPage("asc", cursor, signal),
    autoRefetch: {
      getCursor: createTimelineEventCursor,
      get loadRecent() {
        return SOCIAL_SOURCES.includes(params().source) ? loadRecent : undefined;
      },
    },
  };
}
