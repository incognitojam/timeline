import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { QueryExecutor } from "../db/pool";
import { DISCORD_SUBSCRIPTION } from "../platforms/discord/shared/subscription";
import { subscribe, subscriptionStatus, unsubscribe } from "../platforms/discord/subscriptions";
import { t3OwnerGuard } from "./t3-connection";

export function discordSubscriptionRoutes(db: QueryExecutor, scheduled: boolean) {
  return new Hono()
    .use(DISCORD_SUBSCRIPTION, t3OwnerGuard, bodyLimit({ maxSize: 4096 }))
    .get(DISCORD_SUBSCRIPTION, async c => {
      const id = c.req.query("conversationId");
      if (!id) return c.json({ error: "Choose a conversation." }, 400);
      const status = await subscriptionStatus(db, id);
      if (!scheduled) {
        const problem = "The Timeline scheduler is off.";
        return c.json(status.active ? { ...status, problem } : { active: false, unavailable: problem });
      }
      return c.json(status);
    })
    .post(DISCORD_SUBSCRIPTION, async c => {
      if (!scheduled) return c.json({ error: "The Timeline scheduler is off." }, 409);
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      if (!id || typeof body?.webhook !== "string") return c.json({ error: "Choose a conversation and a webhook." }, 400);
      const result = await subscribe(db, id, body.webhook);
      return c.json(result, "error" in result ? 409 : 200);
    })
    .delete(DISCORD_SUBSCRIPTION, async c => {
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      if (!id || typeof body?.stop !== "string" || !unsubscribe(id, body.stop)) {
        return c.json({ error: "Subscription changed. Reopen to check." }, 409);
      }
      return c.json({ active: false });
    });
}
