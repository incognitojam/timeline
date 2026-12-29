import { hiddenEventExclusionClause } from "../db/events";
import type { QueryExecutor } from "../db/pool";
import { DISCORD_TASK_PROMPT, DISCORD_REPLAY_KEY } from "../platforms/discord/shared/subscription";
import { activeSubscription, eligibleConversation, validWebhook } from "../workspaces/subscriptions";
import { ROUTES } from "../shared/page-routes";
import { isAuthEnabled } from "./auth";
import { mcpAccessForHash } from "./mcp-tokens";

interface PendingFollow {
  conversationId: string;
  account: string;
  webhook: string;
  chat: string;
  tokenHash: string;
  expires: number;
}

// Pending secrets belong only to this service process. A restart cancels them.
const requests = new Map<string, PendingFollow>();
const lifetime = 10 * 60_000;
export const expired = "This request expired or was cancelled. Ask the receiving chat to start again.";

export function pairing(id: string, conversationId: string) {
  const request = requests.get(id);
  if (request?.conversationId !== conversationId || request.expires <= Date.now()) return;
  const access = mcpAccessForHash(request.tokenHash);
  if (access && !access.readOnly) return request;
}

export function cancelPairings(conversationId: string) {
  for (const [id, request] of requests) {
    if (request.conversationId === conversationId) requests.delete(id);
  }
}

export function declinePairing(id: string, conversationId: string) {
  return !!pairing(id, conversationId) && requests.delete(id);
}

function reviewTitle(title: string | undefined, webhook: string) {
  const chat = title?.trim();
  const token = webhook.split("/").at(-1);
  if (!chat || !token || /[\p{Cc}\p{Bidi_Control}]/u.test(chat) || !validWebhook(webhook) || chat.includes(token)) return;
  return chat;
}

export async function prepareDiscordFollow(
  db: QueryExecutor, origin: string, tokenHash: string,
  input: { event_id: number; chat_title?: string; webhook_url?: string },
) {
  if (!isAuthEnabled()) return { error: "Enable Timeline web authentication first." };
  const event = await db.get<{ id: string; account: string }>(`
    SELECT e.conversation_id AS id, e.source_account AS account FROM events e
    WHERE e.id = ? AND e.source = 'discord' AND e.type LIKE 'message:guild%'
      AND e.source_deleted_observed_at IS NULL AND ${hiddenEventExclusionClause("e")}`, input.event_id);
  if (!event?.id) return { error: "Choose a visible Discord server message from query_events." };
  const status = await eligibleConversation(db, event.id, "discord");
  if (activeSubscription(event.id, "discord")) return { error: "Already following this conversation. Check Info in Timeline." };
  if (!status.account || status.account !== event.account) return { error: status.unavailable || "Discord account changed." };
  if (requests.size >= 32) return { error: "Too many pending requests. Try again in ten minutes." };
  if (input.webhook_url === undefined && input.chat_title === undefined) {
    return { text: `If you cannot chain tools privately in one execution, stop and use Messages → Info → T3 Code → Follow. Never expose the task result or URL to the model, chat or logs. Only after the user asks, create one T3 schedule_task with ${JSON.stringify({
      bindToCurrentThread: true, enabled: true, prompt: DISCORD_TASK_PROMPT,
      schedule: { type: "webhook", dedupe: { replayKey: DISCORD_REPLAY_KEY } },
    })}. If webhookUrl is missing or boundThreadId isn't this chat, stop and report the problem without creating another task. Otherwise pass webhookUrl directly to prepare_discord_follow as webhook_url in that same execution. Include event_id ${input.event_id} and set chat_title to this chat’s title. Show only the review link and cost warning.` };
  }
  if (!input.webhook_url) return { error: "No URL returned. Check T3 Connect and the existing task. Do not create another." };
  const chat = reviewTitle(input.chat_title, input.webhook_url);
  if (!chat) return { error: "Use the receiving chat’s title and a new task on the configured T3 Connect tunnel." };
  for (const request of requests.values()) {
    if (request.webhook === input.webhook_url && request.expires > Date.now()) {
      return { error: "This task already has a pending request. Use the original link or wait for it to expire." };
    }
  }
  const id = crypto.randomUUID();
  requests.set(id, { conversationId: event.id, account: event.account, chat, webhook: input.webhook_url,
    expires: Date.now() + lifetime, tokenHash });
  setTimeout(() => requests.delete(id), lifetime).unref();
  const path = ROUTES.CONVERSATION.replace(":source", "discord").replace(":conversationId", encodeURIComponent(event.id));
  return { text: `Pending. Give the user this review link in the receiving chat. Only they should open it and approve within ten minutes. Each batch can use AI credits.\n${origin}${path}?follow=${id}` };
}
