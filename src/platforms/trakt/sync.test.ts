import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createTokenManager } from "../../lib/oauth-tokens";
import { traktSyncSource } from "./sync";

const configPath = join(homedir(), ".config/timeline/trakt.json");
const tokens = createTokenManager("trakt");
const inherited = { id: process.env.TRAKT_CLIENT_ID, secret: process.env.TRAKT_CLIENT_SECRET };
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
beforeEach(() => {
  delete process.env.TRAKT_CLIENT_ID;
  delete process.env.TRAKT_CLIENT_SECRET;
});
afterEach(() => {
  tokens.clear();
  rmSync(configPath, { force: true });
  restore("TRAKT_CLIENT_ID", inherited.id);
  restore("TRAKT_CLIENT_SECRET", inherited.secret);
});

test("preflight reads the tokens authorisation saved, not trakt.json", async () => {
  mkdirSync(join(homedir(), ".config/timeline"), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ client_id: "test-client", client_secret: "test-secret" }));
  tokens.clear();
  expect(await traktSyncSource.canSync()).toBe("Trakt not authenticated. Run: bun run src/platforms/trakt/parser-api.ts auth");
  expect(traktSyncSource.authStatus?.()).toBe("needs-reauth");

  tokens.save({ access_token: "test-access", refresh_token: "test-refresh", expires_at: Date.now() + 3_600_000 });

  expect(await traktSyncSource.canSync()).toBeNull();
  expect(traktSyncSource.authStatus?.()).toBe("connected");
});

test("a leftover tokens block in trakt.json doesn't stand in for authorisation", async () => {
  mkdirSync(join(homedir(), ".config/timeline"), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    client_id: "test-client",
    client_secret: "test-secret",
    tokens: { access_token: "test-stale", refresh_token: "test-stale-refresh", expires_at: 0 },
  }));
  tokens.clear();
  expect(await traktSyncSource.canSync()).toBe("Trakt not authenticated. Run: bun run src/platforms/trakt/parser-api.ts auth");
});

test("client credentials from the environment count, as they do for the parser", async () => {
  rmSync(configPath, { force: true });
  expect(traktSyncSource.authStatus?.()).toBe("not-configured");
  expect(await traktSyncSource.canSync()).toStartWith("Trakt not configured.");

  process.env.TRAKT_CLIENT_ID = "test-client";
  process.env.TRAKT_CLIENT_SECRET = "test-secret";
  tokens.save({ access_token: "test-access", refresh_token: "test-refresh", expires_at: Date.now() + 3_600_000 });

  expect(traktSyncSource.authStatus?.()).toBe("connected");
  expect(await traktSyncSource.canSync()).toBeNull();
});
