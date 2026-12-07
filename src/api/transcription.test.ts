import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { getSecret, secretsFilePath } from "../config/secrets";
import { app } from "./index";

const KEY = "planted-key-sentinel-7d1e0c";
const JSON_HEADERS = { "Content-Type": "application/json" };

/** A fake ElevenLabs: answers the subscription route for KEY, and refuses anything else as ElevenLabs does. */
function fakeElevenLabs(requests: { url: string; key: string | null }[]) {
  return spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const key = new Headers(init?.headers).get("xi-api-key");
    requests.push({ url, key });
    if (key !== KEY) {
      // Error bodies can echo what was sent; none of it may reach a response.
      return Response.json({ detail: { status: "invalid_api_key", message: `Invalid key ${key} for Alice Example` } }, { status: 401 });
    }
    return Response.json({ tier: "creator", character_count: 12_000, character_limit: 100_000, next_character_count_reset_unix: 1_798_761_600 });
  }) as typeof fetch);
}

function putKey(value: string) {
  return app.request("/api/secrets/ELEVENLABS_API_KEY", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ value }) });
}

async function status() {
  const res = await app.request("/api/transcription/status");
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, body: JSON.parse(text) };
}

const previousKey = process.env.ELEVENLABS_API_KEY;
let fetchSpy: ReturnType<typeof fakeElevenLabs> | null = null;
beforeEach(() => {
  delete process.env.ELEVENLABS_API_KEY;
  rmSync(secretsFilePath(), { force: true });
});
afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = null;
});
afterAll(() => {
  if (previousKey === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = previousKey;
});

describe("transcription key and balance", () => {
  test("with no key, nothing is sent and the key reads as not set", async () => {
    const requests: { url: string; key: string | null }[] = [];
    fetchSpy = fakeElevenLabs(requests);
    const { body } = await status();
    expect(body).toMatchObject({ key: { name: "ELEVENLABS_API_KEY", source: null }, balance: null, balanceError: null });
    expect(requests).toEqual([]);
  });

  test("a saved key is sent only to ElevenLabs, and only the balance comes back", async () => {
    const requests: { url: string; key: string | null }[] = [];
    fetchSpy = fakeElevenLabs(requests);
    const logs = [spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn")];
    try {
      const saved = await putKey(KEY);
      expect(saved.status).toBe(200);
      expect(await saved.text()).not.toContain(KEY);
      expect(getSecret("ELEVENLABS_API_KEY")).toBe(KEY);

      const { text, body } = await status();
      expect(body).toEqual({
        key: expect.objectContaining({ source: "store", updatedAt: expect.any(String) }),
        balance: { remaining: 88_000, limit: 100_000, resetsAt: "2027-01-01T00:00:00.000Z" },
        balanceError: null,
      });
      expect(text).not.toContain(KEY);
      expect(requests).toEqual([{ url: "https://api.elevenlabs.io/v1/user/subscription", key: KEY }]);
      for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });

  test("a refused key says so without echoing the key or ElevenLabs' message", async () => {
    fetchSpy = fakeElevenLabs([]);
    await putKey("wrong-key-sentinel-41b9");
    const { text, body } = await status();
    expect(body.balance).toBeNull();
    expect(body.balanceError).toBe("ElevenLabs refused the API key (HTTP 401, invalid_api_key)");
    expect(text).not.toContain("wrong-key-sentinel-41b9");
    expect(text).not.toContain("Alice Example");
  });

  test("a key without User read access is told apart from a refused key", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({ detail: { status: "missing_permissions", message: "The API key you used is missing the permission user_read to execute this operation." } }, { status: 401 })) as unknown as typeof fetch);
    await putKey(KEY);
    const { body } = await status();
    expect(body.balance).toBeNull();
    expect(body.balanceError).toBe("The ElevenLabs key does not have User read access (HTTP 401, missing_permissions)");
  });

  test("ElevenLabs being unreachable is reported, not thrown", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
      throw new TypeError(`connect failed to api.elevenlabs.io with ${KEY}`);
    }) as unknown as typeof fetch);
    await putKey(KEY);
    const { text, body } = await status();
    expect(body.balanceError).toBe("Could not reach ElevenLabs");
    expect(text).not.toContain(KEY);
  });

  test("a key in the environment file is reported as such and cannot be replaced here", async () => {
    fetchSpy = fakeElevenLabs([]);
    process.env.ELEVENLABS_API_KEY = KEY;
    const { body } = await status();
    expect(body.key.source).toBe("environment");
    expect(body.balance.remaining).toBe(88_000);
    expect((await putKey("another")).status).toBe(409);
    expect((await app.request("/api/secrets/ELEVENLABS_API_KEY", { method: "DELETE" })).status).toBe(409);
  });

  test("the key is removed and the status route is refused over Funnel", async () => {
    fetchSpy = fakeElevenLabs([]);
    await putKey(KEY);
    const removed = await app.request("/api/secrets/ELEVENLABS_API_KEY", { method: "DELETE" });
    expect(await removed.json()).toEqual({ source: null, updatedAt: null, origin: null });
    expect(getSecret("ELEVENLABS_API_KEY")).toBeUndefined();
    const funnel = await app.request("/api/transcription/status", { headers: { "Tailscale-Funnel-Request": "?1" } });
    expect(funnel.status).toBe(403);
  });

  test("only known ElevenLabs error codes are repeated, so an echoed key never is", async () => {
    await putKey(KEY);
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({ detail: { status: KEY.replaceAll("-", "_"), message: KEY } }, { status: 403 })) as unknown as typeof fetch);
    const { text, body } = await status();
    expect(body.balanceError).toBe("ElevenLabs returned an error (HTTP 403)");
    expect(text).not.toContain(KEY.replaceAll("-", "_"));
  });

  test("requests refuse redirects, so the key cannot follow one", async () => {
    await putKey(KEY);
    const inits: RequestInit[] = [];
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_url: string, init: RequestInit) => {
      inits.push(init);
      throw new TypeError("unexpected redirect");
    }) as unknown as typeof fetch);
    expect((await status()).body.balanceError).toBe("Could not reach ElevenLabs");
    expect(inits.map((init) => init.redirect)).toEqual(["error"]);
  });

  test("a key that cannot go in a header is refused, and one already in the environment is reported, not thrown", async () => {
    expect((await putKey("key-with-\u0100-in-it")).status).toBe(400);
    process.env.ELEVENLABS_API_KEY = "key-with-\u0100-in-it";
    fetchSpy = fakeElevenLabs([]);
    expect((await status()).body.balanceError).toBe("The saved ElevenLabs key cannot be sent; replace it");
  });

  test("a reset date out of range is left out rather than failing the status", async () => {
    await putKey(KEY);
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({ character_count: 1, character_limit: 10, next_character_count_reset_unix: 1e20 })) as unknown as typeof fetch);
    expect((await status()).body.balance).toEqual({ remaining: 9, limit: 10, resetsAt: null });
  });
});
