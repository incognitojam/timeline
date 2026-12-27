import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { QueryExecutor } from "../db/pool";
import { DISCORD_SUBSCRIPTION } from "../platforms/discord/shared/subscription";
import { activeSubscription, subscribe, subscriptionStatus, unsubscribe } from "../platforms/discord/subscriptions";
import { destinations, readProjectIcon, targetSchema } from "../workspaces/t3-chats";
import { cancelPairings, declinePairing, expired, pairing } from "./discord-pairing";
import { t3OwnerGuard } from "./t3-connection";

async function followIcon(c: Context, conversationId: string, followId: string) {
  const follow = activeSubscription(conversationId);
  const changed = () => c.json({ error: "Subscription changed." }, 409);
  if (!follow?.target || follow.id !== followId) return changed();
  try {
    const icon = await readProjectIcon(follow.target, c.req.raw.signal);
    return activeSubscription(conversationId)?.id === followId ? c.json({ icon }) : changed();
  } catch {
    return c.json({ error: "Couldn’t load the T3 project icon." }, 503);
  }
}

export function discordSubscriptionRoutes(db: QueryExecutor, scheduled: boolean) {
  return new Hono()
    .use(DISCORD_SUBSCRIPTION, t3OwnerGuard, bodyLimit({ maxSize: 4096 }))
    .get(DISCORD_SUBSCRIPTION, async c => {
      const id = c.req.query("conversationId");
      if (!id) return c.json({ error: "Choose a conversation." }, 400);
      const iconFor = c.req.query("iconFor");
      if (iconFor !== undefined) return followIcon(c, id, iconFor);
      const status = await subscriptionStatus(db, id);
      if (!scheduled) {
        if (c.req.query("follow") !== undefined || c.req.query("destinations") !== undefined) return c.json({ error: "The Timeline scheduler is off." }, 409);
        const problem = "The Timeline scheduler is off.";
        return c.json(status.active ? { ...status, problem } : { active: false, unavailable: problem });
      }
      if (c.req.query("destinations") !== undefined) {
        if (status.active || status.unavailable || !status.direct) return c.json({ error: "Check the T3 connection and Discord conversation." }, 409);
        try {
          return c.json(await destinations(c.req.query("projectId"), c.req.raw.signal));
        } catch {
          return c.json({ error: "Couldn’t load T3 Code. Check the connection in Settings." }, 503);
        }
      }
      const key = c.req.query("follow");
      if (key !== undefined) {
        const request = pairing(key, id);
        if (!request || status.active || status.unavailable) return c.json({ error: expired }, 409);
        return c.json({ chat: request.chat, task: request.webhook.split("/").at(-2)?.slice(-8) });
      }
      return c.json(status);
    })
    .post(DISCORD_SUBSCRIPTION, async c => {
      if (!scheduled) return c.json({ error: "The Timeline scheduler is off." }, 409);
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      const key = body?.approve;
      const request = id && typeof key === "string" ? pairing(key, id) : undefined;
      if (key !== undefined && !request) return c.json({ error: expired }, 409);
      const webhook = request ? request.webhook : body?.webhook;
      const target = targetSchema.safeParse(body?.target);
      const destination = target.success && webhook === undefined ? target.data
        : typeof webhook === "string" && body?.target === undefined ? webhook : undefined;
      if (!id || !destination) return c.json({ error: "Choose a conversation and one destination." }, 400);
      const result = await subscribe(db, id, destination, request && (account =>
        account === request.account && typeof key === "string" && pairing(key, id) === request ? undefined : expired));
      if (!("error" in result)) cancelPairings(id);
      return c.json(result, "error" in result ? 409 : 200);
    })
    .delete(DISCORD_SUBSCRIPTION, async c => {
      const id = c.req.query("conversationId");
      const body = await c.req.json<Record<string, unknown>>().catch(() => null);
      if (id && typeof body?.decline === "string") {
        if (!declinePairing(body.decline, id)) return c.json({ error: expired }, 409);
        return c.json({ active: false });
      }
      if (!id || typeof body?.stop !== "string" || !unsubscribe(id, body.stop)) {
        return c.json({ error: "Subscription changed. Check the current destination before stopping." }, 409);
      }
      if (!scheduled) return c.json({ active: false, unavailable: "The Timeline scheduler is off." });
      return c.json(await subscriptionStatus(db, id));
    });
}
