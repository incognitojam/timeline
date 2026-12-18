import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { classifyDiscordRoute, DiscordClient, PollVotersUnavailableError, resetDiscordRequestHoldForTests, setDiscordClientSleepForTests } from "./client";

describe("classifyDiscordRoute", () => {
  test("sanitizes channel and message IDs", () => {
    expect(
      classifyDiscordRoute(
        "https://discord.com/api/v10/channels/111111111111111111/messages?limit=100&after=222222222222222222",
      ),
    ).toBe("/channels/:id/messages?after");

    expect(
      classifyDiscordRoute(
        "https://discord.com/api/v10/channels/111111111111111111/messages/222222222222222222/reactions/smile:333333333333333333?limit=100",
      ),
    ).toBe("/channels/:id/messages/:id/reactions/:emoji");

    expect(
      classifyDiscordRoute(
        "https://discord.com/api/v10/channels/111111111111111111/polls/222222222222222222/answers/3?limit=100&after=333333333333333333",
      ),
    ).toBe("/channels/:id/polls/:id/answers/:id");
  });

  test("keeps route intent without exposing guild IDs", () => {
    expect(
      classifyDiscordRoute(
        "https://discord.com/api/v10/guilds/444444444444444444/messages/search?author_id=555555555555555555&min_id=666666666666666666&max_id=777777777777777777",
      ),
    ).toBe("/guilds/:id/messages/search?min_id&max_id");

    expect(
      classifyDiscordRoute(
        "https://discord.com/api/v10/guilds/444444444444444444/emojis",
      ),
    ).toBe("/guilds/:id/emojis");

    expect(
      classifyDiscordRoute(
        "https://discord.com/api/v10/channels/888888888888888888/threads/search?archived=true&offset=25",
      ),
    ).toBe("/channels/:id/threads/search?archived=true");
  });
});

describe("DiscordClient poll voters", () => {
  test("paginates poll answer voters with after and limit 100", async () => {
    const originalFetch = globalThis.fetch;
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: `900000000000000${String(index).padStart(3, "0")}`,
      username: `user-${index}`,
      global_name: index === 0 ? "Alice" : null,
      avatar: index === 0 ? "aaaa1111" : null,
    }));
    const secondPage = [{
      id: "900000000000000100",
      username: "bob",
      global_name: "Bob",
      avatar: "bbbb2222",
    }];
    const calls: URL[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calls.push(url);
      return new Response(JSON.stringify(url.searchParams.has("after") ? { users: secondPage } : { users: firstPage }));
    }) as unknown as typeof fetch;

    try {
      const client = new DiscordClient("test-token");
      const users = await client.fetchPollAnswerVoters(
        "800000000000000001",
        "800000000000000002",
        3,
      );

      expect(users).toHaveLength(101);
      expect(users[0]).toEqual({
        id: firstPage[0].id,
        name: "Alice",
        username: "user-0",
        avatar: "aaaa1111",
      });
      expect(users[1]).toEqual({
        id: firstPage[1].id,
        name: "user-1",
        username: "user-1",
        avatar: null,
      });
      expect(users.at(-1)).toEqual({
        id: "900000000000000100",
        name: "Bob",
        username: "bob",
        avatar: "bbbb2222",
      });
      expect(calls).toHaveLength(2);
      expect(calls[0].searchParams.get("limit")).toBe("100");
      expect(calls[0].searchParams.has("after")).toBe(false);
      expect(calls[1].searchParams.get("limit")).toBe("100");
      expect(calls[1].searchParams.get("after")).toBe(firstPage[99].id);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

});

describe("DiscordClient message reconciliation signals", () => {
  const apiMessage = (id: string) => ({
    id,
    type: 0,
    content: id,
    channel_id: "channel-1",
    author: {
      id: "author-1",
      username: "alice",
      global_name: "Alice",
      discriminator: "0",
      avatar: null,
    },
    timestamp: "2026-01-01T00:00:00.000Z",
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mentions: [],
    attachments: [],
    embeds: [],
    pinned: false,
  });

  test("marks an empty range traversal complete", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("[]")) as unknown as typeof fetch;
    let completed = false;

    try {
      const client = new DiscordClient("test-token");
      for await (const _batch of client.fetchMessagesInRange("channel-1", "1", "3", {
        onComplete: () => { completed = true; },
      })) {
        // Empty response.
      }
      expect(completed).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("does not report a 404 range traversal as complete", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    let completed = false;
    let unavailable: number | undefined;

    try {
      const client = new DiscordClient("test-token");
      for await (const _batch of client.fetchMessagesInRange("channel-1", "1", "3", {
        onComplete: () => { completed = true; },
        onUnavailable: (status) => { unavailable = status; },
      })) {
        // Inaccessible response.
      }
      expect(completed).toBe(false);
      expect(unavailable).toBe(404);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("pages backward until it reaches the lower range bound", async () => {
    const originalFetch = globalThis.fetch;
    const firstPage = Array.from({ length: 100 }, (_, index) => apiMessage(String(299 - index)));
    const secondPage = [apiMessage("199"), apiMessage("150"), apiMessage("100")];
    const calls: URL[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calls.push(url);
      return new Response(JSON.stringify(calls.length === 1 ? firstPage : secondPage));
    }) as unknown as typeof fetch;
    const ids: string[] = [];

    try {
      const client = new DiscordClient("test-token");
      for await (const batch of client.fetchMessagesInRange("channel-1", "100", "300")) {
        ids.push(...batch.map((message) => message.id));
      }
      expect(ids).toHaveLength(102);
      expect(ids).toContain("150");
      expect(ids).toContain("299");
      expect(calls.map((url) => url.searchParams.get("before"))).toEqual(["300", "200"]);
      expect(calls.every((url) => !url.searchParams.has("after"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("only a successful around response can report a message missing", async () => {
    const originalFetch = globalThis.fetch;
    const responses = [new Response("[]"), new Response(null, { status: 404 })];
    globalThis.fetch = (async () => {
      const response = responses.shift();
      if (!response) throw new Error("unexpected fetch");
      return response;
    }) as unknown as typeof fetch;

    try {
      const client = new DiscordClient("test-token");
      expect(await client.checkMessagePresence("channel-1", "message-1")).toEqual({ kind: "missing" });
      expect(await client.checkMessagePresence("channel-1", "message-1")).toEqual({
        kind: "unavailable",
        status: 404,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("DiscordClient request holds", () => {
  const original = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = original;
    resetDiscordRequestHoldForTests();
    setDiscordClientSleepForTests(null);
    setSystemTime();
  });

  test("a 429 stops the job and blocks every client for the longest interval", async () => {
    const start = Date.parse("2026-07-01T00:00:00Z");
    setSystemTime(new Date(start));
    let requests = 0;
    globalThis.fetch = (async () => {
      if (++requests === 1) return Response.json({ retry_after: 5.25 }, {
        status: 429, headers: { "Retry-After": "1", "X-RateLimit-Reset-After": "3" },
      });
      return Response.json({ id: "user-1", username: "alice" });
    }) as unknown as typeof fetch;

    const client = new DiscordClient("test-token");
    await expect(client.getCurrentUser()).rejects.toThrow("HTTP 429");
    expect(client.getStats()).toMatchObject({
      totalRequests: 1, rateLimit429Count: 1, retrySleepCount: 0, networkRetryCount: 0,
      routeStatusCounts: { "/users/@me": { "429": 1 } },
    });
    const other = new DiscordClient("test-token");
    setSystemTime(new Date(start + 5249));
    setDiscordClientSleepForTests(async ms => {
      expect(requests).toBe(1);
      expect(ms).toBe(1);
      setSystemTime(new Date(Date.now() + ms));
    });
    expect(await other.getCurrentUser()).toEqual({ id: "user-1", username: "alice" });
    expect(Date.now()).toBe(start + 5250);
    expect(requests).toBe(2);
  });

  test("a successful response with an exhausted bucket makes the next job wait without failing", async () => {
    const start = Date.parse("2026-07-01T00:00:00Z");
    setSystemTime(new Date(start));
    const sent: number[] = [];
    globalThis.fetch = (async () => {
      sent.push(Date.now());
      return Response.json({ id: "user-1", username: "alice" }, {
        headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "1" },
      });
    }) as unknown as typeof fetch;
    setDiscordClientSleepForTests(async ms => { setSystemTime(new Date(Date.now() + ms)); });
    const other = new DiscordClient("test-token");
    await new DiscordClient("test-token").getCurrentUser();
    expect(Date.now()).toBe(start);
    expect(await other.getCurrentUser()).toMatchObject({ id: "user-1" });
    expect(sent).toEqual([start, start + 1500]);
    expect(other.getStats().proactiveRateLimitSleepMs).toBe(1500);
  });

  test("a 401 blocks another job already waiting to dispatch after a channel-local 403", async () => {
    setSystemTime(new Date("2026-07-01T00:00:00Z"));
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    setDiscordClientSleepForTests(() => {
      waiting.resolve();
      return release.promise;
    });
    let requests = 0;
    globalThis.fetch = (async () => new Response(null, { status: ++requests === 1 ? 403 : 401 })) as unknown as typeof fetch;

    const first = new DiscordClient("test-token");
    expect(await first.getChannel("one")).toBeNull();
    const pending = first.getChannel("two");
    await waiting.promise;
    await expect(new DiscordClient("test-token").fetchGuildChannels("guild")).rejects.toThrow("HTTP 401");
    release.resolve();
    await expect(pending).rejects.toThrow("HTTP 401");
    expect(first.getStats().networkRetryCount).toBe(0);
    expect(requests).toBe(2);
  });

  test("a terminal 503 preserves the exhausted window for the next job without an extra wait", async () => {
    setSystemTime(new Date("2026-07-01T00:00:00Z"));
    const sleeps: number[] = [];
    let requests = 0;
    setDiscordClientSleepForTests(async ms => { sleeps.push(ms); });
    globalThis.fetch = (async () => {
      requests++;
      const headers = requests === 9 ? { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "60" } : undefined;
      return new Response(null, { status: 503, headers });
    }) as unknown as typeof fetch;

    const client = new DiscordClient("test-token");
    await expect(client.getCurrentUser()).rejects.toThrow("rate limited");
    expect(client.getStats()).toMatchObject({ proactiveRateLimitSleepCount: 0, retrySleepCount: 8 });
    expect(sleeps.filter(ms => ms >= 1000)).toEqual([2000, 3000, 5000, 9000, 17000, 33000, 65000, 129000]);
    const controller = new AbortController();
    setDiscordClientSleepForTests(async ms => {
      expect(ms).toBe(60_500);
      controller.abort();
    });
    await expect(new DiscordClient("test-token", controller.signal).getCurrentUser()).rejects.toThrow("aborted");
    expect(requests).toBe(9);
  });
});

for (const status of [400, 403, 404]) {
  test(`first-page ${status} reports unavailable rather than empty voters`, async () => {
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => { requests++; return new Response(null, {status}); }) as unknown as typeof fetch;
    try {
      await expect(new DiscordClient("test-token").fetchPollAnswerVoters("channel", "message", 1)).rejects.toBeInstanceOf(PollVotersUnavailableError);
      expect(requests).toBe(1);
    } finally { globalThis.fetch = original; }
  });
}
test("503 is retried and never treated as unavailable", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  setDiscordClientSleepForTests(async () => {});
  globalThis.fetch = (async () => ++requests === 1 ? new Response(null, { status: 503 }) : Response.json({ users: [] })) as unknown as typeof fetch;
  try {
    expect(await new DiscordClient("test-token").fetchPollAnswerVoters("channel", "message", 1)).toEqual([]);
    expect(requests).toBe(2);
  } finally {
    globalThis.fetch = original;
    setDiscordClientSleepForTests(null);
  }
});
