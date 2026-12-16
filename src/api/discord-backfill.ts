import { MessageChannel, type Worker } from "node:worker_threads";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { snowflake } from "../platforms/discord/reaction-backfill";
import { BACKFILL_PATH, type BackfillCommand, type BackfillResponse } from "../platforms/discord/shared/backfill";
import { isAuthEnabled } from "./auth";
import { ownOrigin } from "./request-guard";

const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("access"), guild: snowflake }),
  z.strictObject({ action: z.literal("preview"), guild: snowflake, channel: z.union([snowflake, z.literal("all")]) }),
  z.strictObject({ action: z.literal("start"), id: z.uuid() }),
  z.strictObject({ action: z.literal("stop"), id: z.uuid() }),
]);

let scheduler: () => Worker | null = () => null;

export function setBackfillWorker(getWorker: () => Worker | null) {
  scheduler = getWorker;
}

function send(worker: Worker, cmd: BackfillCommand) {
  const { port1, port2 } = new MessageChannel();
  let timeout: ReturnType<typeof setTimeout>;
  return new Promise<BackfillResponse | { error: string }>((resolve, reject) => {
    const waitMs = 30_000;
    timeout = setTimeout(reject, waitMs);
    port1.once("message", resolve);
    worker.postMessage({ type: "discord-backfill", cmd, deadline: Date.now() + waitMs, port: port2 }, [port2]);
  }).finally(() => {
    clearTimeout(timeout);
    port1.close();
  });
}

export const backfillRoutes = new Hono().post(BACKFILL_PATH, bodyLimit({ maxSize: 1024, onError: c => c.json({ error: "Request too large." }, 413) }), async c => {
  c.header("Cache-Control", "no-store");
  const origin = ownOrigin(c.req.url, c.req.header("X-Forwarded-Proto"));
  if (!isAuthEnabled() || c.get("uploadSources") || !origin.startsWith("https://") || c.req.header("Origin") !== origin) {
    return c.json({ error: "Sign in to Timeline over HTTPS." }, 403);
  }
  const parsed = command.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Check your server and channel selection." }, 400);
  const worker = scheduler();
  if (!worker) return c.json({ error: "The sync worker is unavailable." }, 503);
  try {
    const result = await send(worker, parsed.data);
    return c.json(result, "error" in result ? 409 : 200);
  } catch {
    if (parsed.data.action === "access") return c.json({ error: "Bot access check timed out. Check again." }, 503);
    return c.json({ error: "The worker did not respond. Check progress before retrying." }, 503);
  }
});
