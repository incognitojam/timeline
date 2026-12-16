import { afterEach, beforeEach, expect, test } from "bun:test";
import { Worker } from "node:worker_threads";
import { deleteSecret, getSecret } from "../config/secrets";
import { BACKFILL_PATH, BOT_SECRET } from "../platforms/discord/shared/backfill";
import { setBackfillWorker } from "./discord-backfill";
import { app } from "./index";

const original = process.env.AUTH_PASSWORD;
const origin = "https://localhost";
const headers = { origin, authorization: "Basic " + btoa(":synthetic"), "X-Forwarded-Proto": "https" };
const send = (body: unknown, overrides = {}) => app.request(`http://localhost${BACKFILL_PATH}`, {
  method: "POST", headers: { ...headers, ...overrides, "Content-Type": "application/json" }, body: JSON.stringify(body),
});

beforeEach(() => { process.env.AUTH_PASSWORD = "synthetic"; });
afterEach(() => {
  if (original === undefined) delete process.env.AUTH_PASSWORD;
  else process.env.AUTH_PASSWORD = original;
  setBackfillWorker(() => null);
});

test("Discord maintenance requires an authenticated same-origin HTTPS request and rejects unrecognized parameters", async () => {
  const status = { action: "status" };
  expect((await send(status, { authorization: "" })).status).toBe(401);
  expect((await send(status, { origin: "https://example.com" })).status).toBe(403);
  expect((await send(status, { origin: "http://localhost", "X-Forwarded-Proto": "http" })).status).toBe(403);
  expect((await send({ action: "access", guild: "22", token: "synthetic" })).status).toBe(400);
  expect((await send({ action: "access", guild: "22/roles" })).status).toBe(400);
  expect((await send({ ...status, token: "synthetic" })).status).toBe(400);
  expect((await send({ action: "preview", guild: "22", channel: "33", account: "11" })).status).toBe(400);
  expect((await send({ action: "start", id: crypto.randomUUID(), token: "Bot synthetic" })).status).toBe(400);
  expect((await send({ action: "access", guild: "22", token: "synthetic" })).status).toBe(400);
  expect((await send({ action: "access", guild: "22/roles" })).status).toBe(400);
  expect((await send({ ...status, token: "x".repeat(1500) })).status).toBe(413);
  expect((await send(status)).status).toBe(503);
  delete process.env.AUTH_PASSWORD;
  expect((await send(status)).status).toBe(403);
});

test("the saved bot token can be replaced and removed without reading it back over HTTP", async () => {
  const name = BOT_SECRET.name;
  const previous = process.env[name];
  delete process.env[name];
  const url = `http://localhost/api/secrets/${name}`;
  try {
    for (const value of ["synthetic-first", "synthetic-second"]) {
      const response = await app.request(url, {
        method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ value }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ source: "store", origin: null, updatedAt: expect.any(String) });
      expect(getSecret(name)).toBe(value);
    }
    const removed = await app.request(url, { method: "DELETE", headers });
    expect(await removed.json()).toEqual({ source: null, origin: null, updatedAt: null });
    expect(getSecret(name)).toBeUndefined();
  } finally {
    deleteSecret(name);
    if (previous !== undefined) process.env[name] = previous;
  }
});

test("Discord maintenance uses a private reply port to start only the selected preview", async () => {
  const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(`
    import { parentPort } from "node:worker_threads";
    parentPort.on("message", ({ type, cmd, port }) => {
      if (type === "discord-backfill" && cmd.action === "access" && cmd.guild === "22") port.postMessage({ access: { joined: true } });
      if (type === "discord-backfill" && cmd.action === "start" && !("token" in cmd)) port.postMessage({ error: "Preview expired" });
      port.close();
    });
  `)));
  try {
    setBackfillWorker(() => worker);
    const check = await send({ action: "access", guild: "22" });
    expect(check.headers.get("Cache-Control")).toBe("no-store");
    expect(await check.json()).toEqual({ access: { joined: true } });
    const response = await send({ action: "start", id: crypto.randomUUID() });
    expect(response.status).toBe(409);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Preview expired" });
  } finally {
    await worker.terminate();
  }
});
