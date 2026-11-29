import { createTokenManager, deriveOAuthAuthStatus, type OAuthTokens } from "../../lib/oauth-tokens";
import { isConfigured, syncTrakt } from "./parser-api";
import type { SyncSource, SyncOptions, SyncResult } from "../../sync/types";

const AUTH_COMMAND = "bun run src/platforms/trakt/parser-api.ts auth";

export const traktSyncSource: SyncSource = {
  name: "trakt",
  description: "Sync Trakt watch history via API",
  enabled: true,
  configSchema: [
    {
      key: "account",
      type: "string",
      label: "Account",
      description: "Account name stored with imported watch history",
      required: true,
    },
  ],

  authStatus() {
    return deriveOAuthAuthStatus(isConfigured(), createTokenManager<OAuthTokens>("trakt").load());
  },

  async canSync(_config?: Record<string, unknown>): Promise<string | null> {
    // Client credentials come from trakt.json or the environment, as the parser reads them.
    if (!isConfigured()) {
      return `Trakt not configured. Create ~/.config/timeline/trakt.json with client_id and client_secret, or set TRAKT_CLIENT_ID and TRAKT_CLIENT_SECRET, then run: ${AUTH_COMMAND}`;
    }

    // `parser-api.ts auth` saves the tokens in app-state, not in trakt.json.
    const tokens = createTokenManager<OAuthTokens>("trakt").load();
    if (!tokens) {
      return `Trakt not authenticated. Run: ${AUTH_COMMAND}`;
    }

    // Note: We don't check expiry here because the parser auto-refreshes tokens
    // Just check that we have a refresh token
    if (!tokens.refresh_token) {
      return `Trakt missing refresh token. Run: ${AUTH_COMMAND}`;
    }

    return null;
  },

  async sync(options: SyncOptions): Promise<SyncResult> {
    const startTime = Date.now();
    const sourceConfig = options.config.sources["trakt"];

    if (!sourceConfig?.account) {
      return {
        source: "trakt",
        success: false,
        eventsAdded: 0,
        eventsUpdated: 0,
        error: "Missing 'account' in sync config for trakt. Add account = \"name\" to [sync.trakt] in config.toml",
        durationMs: Date.now() - startTime,
      };
    }

    const accountName = sourceConfig.account;

    try {
      if (options.verbose) {
        console.log(`[trakt] Starting sync for account: ${accountName}`);
      }

      const stats = await syncTrakt(accountName, { headless: true });

      return {
        source: "trakt",
        success: true,
        eventsAdded: stats.imported,
        eventsUpdated: 0,
        durationMs: Date.now() - startTime,
      };
    } catch (error) {
      return {
        source: "trakt",
        success: false,
        eventsAdded: 0,
        eventsUpdated: 0,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      };
    }
  },
};
