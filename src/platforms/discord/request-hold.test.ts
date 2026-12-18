import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { DiscordRequestHold } from "./request-hold";

const start = Date.parse("2026-07-01T00:00:00Z");
beforeEach(() => setSystemTime(new Date(start)));
afterEach(() => setSystemTime());

test("blocks dispatch while reading a 429 body and keeps the longer overlapping deadline", async () => {
  const hold = new DiscordRequestHold("Rejected");
  const body = new TransformStream();
  const observed = hold.observe(new Response(body.readable, { status: 429 }));
  expect(() => hold.check()).toThrow("Waiting for a retry interval");
  await hold.observe(new Response(null, {
    status: 429, headers: { "Retry-After": new Date(start + 10_000).toUTCString() },
  }));
  const writer = body.writable.getWriter();
  await writer.write(new TextEncoder().encode('{"retry_after":1}'));
  await writer.close();
  await observed;
  expect(hold.remainingMs()).toBe(10_000);
});

test("a service outage can also request a pause without an exhausted bucket", async () => {
  const hold = new DiscordRequestHold("Rejected");
  await hold.observe(new Response(null, { status: 503, headers: { "Retry-After": "600" } }));
  expect(hold.remainingMs()).toBe(600_000);
});

test("keeps a minimum pause on elapsed HTTP dates and an exhausted response without a reset", async () => {
  const hold = new DiscordRequestHold("Rejected");
  await hold.observe(new Response(null, {
    status: 429, headers: { "Retry-After": new Date(start - 1000).toUTCString() },
  }));
  expect(hold.remainingMs()).toBe(100);
  await hold.observe(new Response(null, { headers: { "X-RateLimit-Remaining": "0" } }));
  expect(hold.remainingMs()).toBe(1000);
});

test("missing, malformed and overflowing 429 intervals cannot trigger a short retry", async () => {
  for (const retry of ["", "-1", "3s", "99999999999999"]) {
    const hold = new DiscordRequestHold("Rejected");
    await hold.observe(new Response("busy", { status: 429, headers: { "Retry-After": retry } }));
    expect(hold.remainingMs()).toBe(Infinity);
    expect(() => hold.check()).toThrow("until service restart");
  }
});

test("a 401 closes the rejected response and blocks this integration alone", async () => {
  const hold = new DiscordRequestHold("Rejected");
  const response = new Response("invalid", { status: 401 });
  await expect(hold.observe(response)).rejects.toThrow("Rejected");
  expect(response.bodyUsed).toBe(true);
  expect(() => hold.check()).toThrow("Rejected");
  expect(() => new DiscordRequestHold("Other").check()).not.toThrow();
});
