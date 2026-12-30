import { describeFilter, type EventFilter } from "../workspaces/event-filters";
import { conversationTitleSql } from "../db/conversations";
import { conversationTypeClause } from "../db/conversation-types";
import { hiddenEventExclusionClause } from "../db/events";
import type { QueryExecutor } from "../db/pool";
import { googleMessagesLabel } from "../platforms/google-messages/subscription";
import type { FollowSource } from "../shared/t3-integration";
import { chatFollows, stopFilter, subscribe, subscribeFilter, unsubscribe } from "../workspaces/subscriptions";
import { type ChatAddress, chatProblem, resolveChat } from "../workspaces/t3-chats";
import { getT3Connection } from "../workspaces/t3-client";

type Action = { filter: EventFilter } | { event_id: number } | { follow_id: string } | "list";
interface Conversation {
  source: FollowSource;
  account: string;
  conversationId: string;
  title: string | null;
  id: number;
}

async function visibleMessage(db: QueryExecutor, key: number | Pick<Conversation, "source" | "account" | "conversationId">) {
  const args = typeof key === "number" ? [key] : [key.source, key.account, key.conversationId];
  const event = await db.get<Conversation>(`SELECT e.id, e.source, e.source_account AS account, e.conversation_id AS conversationId,
    CASE WHEN e.source = 'discord' THEN e.raw_data ->> '$._channel.name'
      ELSE ${conversationTitleSql("e")} END AS title
    FROM events e WHERE ${typeof key === "number" ? "e.id = ?" : "e.source = ? AND e.source_account = ? AND e.conversation_id = ?"}
      AND (e.source = 'google-messages' OR (e.source = 'discord' AND e.type LIKE 'message:guild%'))
      AND e.conversation_id IS NOT NULL AND ${conversationTypeClause("e.")}
      AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")}
    ORDER BY e.timestamp DESC LIMIT 1`, ...args);
  if (event?.source === "google-messages") event.title = await googleMessagesLabel(db, event.conversationId, event.title);
  return event;
}

function label(event: Conversation) {
  return { source: event.source, title: event.title?.slice(0, 160), event_id: event.id };
}

export function conversationFollows(db: QueryExecutor, origin: string, allowed: () => boolean) {
  return async (address: ChatAddress, action: Action, signal: AbortSignal): Promise<{ text: string } | { error: string }> => {
    const token = getT3Connection()?.token;
    const authorized = () => !signal.aborted && allowed() && token === getT3Connection()?.token;
    const target = await resolveChat(address, signal).catch(error => ({ error: chatProblem(error) }));
    if (!("chat" in target)) return target;
    if (!authorized()) return { error: "Access changed. Check Timeline and T3 Code." };
    if (action === "list") {
      const items = await Promise.all(chatFollows(address).map(async row => {
        if (row.source === "filter") return { follow_id: row.id, description: await describeFilter(db, row.filter), filter: row.filter, problem: row.problem };
        const source = row.source ?? "discord";
        const event = await visibleMessage(db, { ...row, source });
        return { follow_id: row.id, ...(event ? label(event) : { source, title: "Unavailable" }), problem: row.problem };
      }));
      return { text: JSON.stringify(items) };
    }
    if ("follow_id" in action) {
      const row = chatFollows(address).find(item => item.id === action.follow_id);
      return row && (row.source === "filter" ? stopFilter(row.id) : unsubscribe(row.conversationId, row.source ?? "discord", row.id))
        ? { text: "Stopped following. An in-flight delivery may still arrive." }
        : { error: "No such follow in this chat. Check list_follows." };
    }
    if ("filter" in action) return subscribeFilter(db, action.filter, target, origin, authorized);
    const event = await visibleMessage(db, action.event_id);
    if (!event?.conversationId) return { error: "Choose a visible Discord server or Google Messages message from query_events." };
    const result = await subscribe(db, event.conversationId, event.source, target, origin, {
      environmentId: target.environmentId, account: event.account, authorized,
    });
    if ("error" in result) {
      if (!("existing" in result)) return { error: result.error };
      const existing = result.existing;
      return { text: `Already following. Unchanged. ${JSON.stringify({ ...label(event), destination: existing })}` };
    }
    return { text: `Following new messages in this chat. Each batch can use AI credits. ${JSON.stringify({ ...label(event), follow_id: result.id })}` };
  };
}
