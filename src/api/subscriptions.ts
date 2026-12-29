import { GMAIL_SUBSCRIPTIONS } from "../platforms/google/gmail/shared/search";
import { subscriptionPath, type FollowSource } from "../shared/t3-integration";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { QueryExecutor } from "../db/pool";
import { activeSubscription, gmailSubscriptions, stopGmail, subscribe, subscriptionStatus, unsubscribe } from "../workspaces/subscriptions";
import { destinations, readProjectIcon, targetSchema } from "../workspaces/t3-chats";
import { cancelPairings, declinePairing, expired, pairing } from "./discord-pairing";
import { t3OwnerGuard } from "./t3-connection";

function parseDestination(source: FollowSource, target: unknown, webhook: unknown) {
  if (webhook === undefined) return targetSchema.safeParse(target).data;
  if (source === "discord" && typeof webhook === "string" && target === undefined) return webhook;
}

async function followIcon(c: Context, source: FollowSource, conversationId: string, followId: string) {
  const follow = activeSubscription(conversationId, source);
  const changed = () => c.json({ error: "Subscription changed." }, 409);
  if (!follow?.target || follow.id !== followId) return changed();
  try {
    const icon = await readProjectIcon(follow.target, c.req.raw.signal);
    return activeSubscription(conversationId, source)?.id === followId ? c.json({ icon }) : changed();
  } catch {
    return c.json({ error: "Couldn’t load the T3 project icon." }, 503);
  }
}

export function subscriptionRoutes(db: QueryExecutor, scheduled: boolean) {
  return new Hono()
    .use(GMAIL_SUBSCRIPTIONS, t3OwnerGuard, bodyLimit({ maxSize: 4096 }))
    .get(GMAIL_SUBSCRIPTIONS, async c => c.json(await gmailSubscriptions(db, scheduled)))
    .delete(GMAIL_SUBSCRIPTIONS, async c => {
      const body = await c.req.json<{ stop?: unknown }>().catch(() => null);
      if (typeof body?.stop !== "string" || !stopGmail(body.stop)) return c.json({ error: "Subscription changed. Refresh to check." }, 409);
      return c.json(await gmailSubscriptions(db, scheduled));
    })
    .route("/", routes(db, scheduled, "discord"))
    .route("/", routes(db, scheduled, "google-messages"));
}

function routes(db: QueryExecutor, scheduled: boolean, source: FollowSource) {
  const path = subscriptionPath(source);
  return new Hono()
    .use(path, t3OwnerGuard, bodyLimit({ maxSize: 4096 }))
    .get(path, async c => {
      const id = c.req.query("conversationId");
      if (!id) return c.json({ error: "Choose a conversation." }, 400);
      const iconFor = c.req.query("iconFor");
      if (iconFor !== undefined) return followIcon(c, source, id, iconFor);
      const status = await subscriptionStatus(db, id, source);
      if (!scheduled) {
        if (c.req.query("follow") !== undefined || c.req.query("destinations") !== undefined) return c.json({ error: "The Timeline scheduler is off." }, 409);
        const problem = "The Timeline scheduler is off.";
        return c.json(status.active ? { ...status, problem } : { active: false, unavailable: problem });
      }
      if (c.req.query("destinations") !== undefined) {
        if (status.active || status.unavailable || !status.direct) return c.json({ error: "Check the T3 connection and conversation." }, 409);
        try {
          return c.json(await destinations(c.req.query("projectId"), c.req.raw.signal));
        } catch {
          return c.json({ error: "Couldn’t load T3 Code. Check the connection in Settings." }, 503);
        }
      }
      const key = c.req.query("follow");
      if (key !== undefined) {
        const request = source === "discord" && pairing(key, id);
        if (!request || status.active || status.unavailable) return c.json({ error: expired }, 409);
        return c.json({ chat: request.chat, task: request.webhook.split("/").at(-2)?.slice(-8) });
      }
      return c.json(status);
    })
    .post(path, async c => {
      if (!scheduled) return c.json({ error: "The Timeline scheduler is off." }, 409);
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      const key = body?.approve;
      const request = source === "discord" && id && typeof key === "string" ? pairing(key, id) : undefined;
      if (key !== undefined && !request) return c.json({ error: expired }, 409);
      const webhook = request ? request.webhook : body?.webhook;
      const destination = parseDestination(source, body?.target, webhook);
      if (!id || !destination) return c.json({ error: "Choose a conversation and one destination." }, 400);
      const result = await subscribe(db, id, source, destination, request && (account =>
        account === request.account && typeof key === "string" && pairing(key, id) === request ? undefined : expired));
      if (source === "discord" && !("error" in result)) cancelPairings(id);
      return c.json(result, "error" in result ? 409 : 200);
    })
    .delete(path, async c => {
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      if (source === "discord" && id && typeof body?.decline === "string") {
        if (!declinePairing(body.decline, id)) return c.json({ error: expired }, 409);
        return c.json({ active: false });
      }
      if (!id || typeof body?.stop !== "string" || !unsubscribe(id, source, body.stop)) {
        return c.json({ error: "Subscription changed. Check the current destination before stopping." }, 409);
      }
      if (!scheduled) return c.json({ active: false, unavailable: "The Timeline scheduler is off." });
      return c.json(await subscriptionStatus(db, id, source));
    });
}
