import { GMAIL_SUBSCRIPTIONS } from "../platforms/google/gmail/shared/search";
import { subscriptionPath, type FollowSource } from "../shared/t3-integration";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { QueryExecutor } from "../db/pool";
import { activeSubscription, gmailSubscriptions, stopGmail, subscribe, subscriptionStatus, unsubscribe } from "../workspaces/subscriptions";
import { destinations, readProjectIcon, targetSchema } from "../workspaces/t3-chats";
import { ownOrigin } from "./request-guard";
import { t3OwnerGuard } from "./t3-connection";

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
        if (c.req.query("destinations") !== undefined) return c.json({ error: "The Timeline scheduler is off." }, 409);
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
      return c.json(status);
    })
    .post(path, async c => {
      if (!scheduled) return c.json({ error: "The Timeline scheduler is off." }, 409);
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      const destination = targetSchema.safeParse(body?.target).data;
      if (!id || !destination) return c.json({ error: "Choose a conversation and one destination." }, 400);
      const result = await subscribe(db, id, source, destination, ownOrigin(c.req.url, c.req.header("X-Forwarded-Proto")));
      return "error" in result ? c.json({ error: result.error }, 409) : c.json(result);
    })
    .delete(path, async c => {
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      if (!id || typeof body?.stop !== "string" || !unsubscribe(id, source, body.stop)) {
        return c.json({ error: "Subscription changed. Check the current destination before stopping." }, 409);
      }
      if (!scheduled) return c.json({ active: false, unavailable: "The Timeline scheduler is off." });
      return c.json(await subscriptionStatus(db, id, source));
    });
}
