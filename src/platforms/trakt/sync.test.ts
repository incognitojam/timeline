import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createTokenManager } from "../../lib/oauth-tokens";
import { traktSyncSource } from "./sync";

const configPath = join(homedir(), ".config/timeline/trakt.json");
const tokens = createTokenManager("trakt");
afterEach(() => {
  tokens.clear();
  rmSync(configPath, { force: true });
});

test("preflight reads the tokens authorisation saved, not trakt.json", async () => {
  mkdirSync(join(homedir(), ".config/timeline"), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ client_id: "test-client", client_secret: "test-secret" }));
  tokens.clear();
  expect(await traktSyncSource.canSync()).toBe("Trakt not authenticated. Run: bun run src/platforms/trakt/parser-api.ts");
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
  expect(await traktSyncSource.canSync()).toBe("Trakt not authenticated. Run: bun run src/platforms/trakt/parser-api.ts");
});
