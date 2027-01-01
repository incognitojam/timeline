import { describeFilter, type EventFilter } from "../workspaces/event-filters";
import type { QueryExecutor } from "../db/pool";
import { type FollowMessage, visibleMessage, chatFollows, stopFollow, subscribe, subscribeFilter } from "../workspaces/subscriptions";
import { type ChatAddress, chatProblem, resolveChat } from "../workspaces/t3-chats";
import { getT3Connection } from "../workspaces/t3-client";

type Action = { filter: EventFilter } | { event_id: number } | { follow_id: string } | "list";
function label(event: FollowMessage) {
  return { source: event.source, title: event.title ?? undefined, server: event.server ?? undefined, event_id: event.id };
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
      return row && stopFollow(row.id)
        ? { text: "Stopped following. An in-flight delivery may still arrive." }
        : { error: "No such follow in this chat. Check list_follows." };
    }
    if ("filter" in action) return subscribeFilter(db, action.filter, target, origin, authorized);
    const selected = await visibleMessage(db, action.event_id);
    const event = selected?.dm ? await visibleMessage(db, selected) : selected;
    if (!event?.conversationId) return { error: "Choose a visible Discord DM, group DM or server post, Google Messages text or WhatsApp message from query_events." };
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
