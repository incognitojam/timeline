import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { secretsFilePath } from "../config/secrets";
import { createOAuth2Client } from "./oauth2-client";
import { createTokenManager } from "./oauth-tokens";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(secretsFilePath(), { force: true });
});

const SENT = "test-refresh-sent-to-provider";

function client() {
  return createOAuth2Client({
    provider: {
      name: "Example",
      authUrl: "https://provider.example.com/authorize",
      tokenUrl: "https://provider.example.com/token",
      authMethod: "body",
      contentType: "form",
    },
    credentials: { clientId: "test-client", clientSecret: "test-secret" },
    stateKey: "trakt",
  });
}

function respond(response: Response) {
  globalThis.fetch = (async () => response) as unknown as typeof fetch;
}

async function refreshError(response: Response): Promise<string> {
  respond(response);
  createTokenManager("trakt").save({ access_token: "test-access", refresh_token: SENT, expires_at: 0 });
  const current = createTokenManager("trakt").load();
  if (!current) throw new Error("expected stored tokens");
  try {
    await client().refresh(current);
  } catch (error) {
    return String(error);
  }
  throw new Error("expected the refresh to fail");
}

test("refresh errors keep a standard error code and drop whatever else the provider sent", async () => {
  expect(await refreshError(Response.json({ error: "invalid_grant", error_description: SENT }, { status: 400 })))
    .toBe("Error: Token refresh failed (HTTP 400): invalid_grant");
  expect(await refreshError(Response.json({ error: SENT.replaceAll("-", "_") }, { status: 400 })))
    .toBe("Error: Token refresh failed (HTTP 400)");
  expect(await refreshError(new Response(SENT, { status: 429, headers: { "Retry-After": SENT } })))
    .toBe("Error: Token refresh failed (HTTP 429)");
  expect(await refreshError(new Response("", { status: 429, headers: { "Retry-After": "120" } })))
    .toBe("Error: Token refresh failed (HTTP 429) (Retry-After: 120)");
});

test("a successful response that isn't usable tokens fails without quoting it or replacing the stored ones", async () => {
  for (const body of [SENT, JSON.stringify({ token_type: "bearer", note: SENT })]) {
    const error = await refreshError(new Response(body, { status: 200 }));
    expect(error).not.toContain(SENT);
    expect(createTokenManager("trakt").load()).toMatchObject({ refresh_token: SENT });
  }
});

test("a refresh returns the tokens it stored, grant included, and refuses to carry on with a cleared grant", async () => {
  const manager = createTokenManager("trakt");
  const granted = manager.save({ access_token: "test-access", refresh_token: SENT, expires_at: 0 });
  respond(Response.json({ access_token: "test-access-2", refresh_token: "test-refresh-2", expires_in: 3600 }));
  const refreshed = await client().refresh(granted);
  expect(refreshed).toEqual(manager.load());
  expect(refreshed?.grant_id).toBe(granted.grant_id);

  // Cleared while the provider was answering.
  globalThis.fetch = (async () => {
    manager.clear();
    return Response.json({ access_token: "test-access-3", refresh_token: "test-refresh-3", expires_in: 3600 });
  }) as unknown as typeof fetch;
  if (!refreshed) throw new Error("expected a refresh");
  await expect(client().refresh(refreshed)).rejects.toThrow("cleared or authorized again during the refresh");
  expect(manager.load()).toBeNull();
});
