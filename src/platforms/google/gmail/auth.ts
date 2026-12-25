import { z } from "zod";
import { deleteSyncState, getAppStateDb } from "../../../db/app-state";
import { createOAuth2Client } from "../../../lib/oauth2-client";
import { createTokenManager, type OAuthTokens } from "../../../lib/oauth-tokens";
import { getSyncSourceRow, upsertSyncSourcePatch } from "../../../sync/config";
import { googleOAuth, webClientFile } from "../oauth";
import { gmailCache } from "./shared/preview";

export const gmailRetry = "gmail:retry";
const scope = "https://www.googleapis.com/auth/gmail.readonly";
export const gmailRoot = "https://gmail.googleapis.com/gmail/v1/users/me/";
type Client = z.infer<typeof webClientFile>["web"];
interface Grant extends OAuthTokens {
  client: Client;
  grant: string;
  account: string;
}

const stored = createTokenManager<Grant>("gmail");
export const gmailGrant = stored.load;

function oauth(client: Client, redirectUri?: string) {
  return createOAuth2Client<Grant>({
    provider: { ...googleOAuth, name: "Gmail", scopes: [scope] },
    credentials: { clientId: client.client_id, clientSecret: client.client_secret },
    stateKey: "gmail", redirectUri, guardRefresh: true,
    tokenExtractor(response, previous) {
      const token = z.object({
        access_token: z.string().min(1), expires_in: z.number().positive(),
        refresh_token: z.string().min(1).optional(), scope: z.string().optional(),
      }).parse(response);
      const refresh = token.refresh_token ?? previous?.refresh_token;
      if (!refresh || (token.scope ?? (previous && scope)) !== scope) throw new Error("Incomplete Gmail grant.");
      return {
        access_token: token.access_token, refresh_token: refresh, expires_at: Date.now() + token.expires_in * 1000,
        client, grant: previous?.grant ?? crypto.randomUUID(), account: previous?.account ?? "",
      };
    },
  });
}

export function beginGmailConnection(redirectUri: string, file: unknown) {
  const initial = stored.load();
  const client = file === undefined && initial ? initial.client : webClientFile.parse(file).web;
  const flow = oauth(client, redirectUri).beginAuthorization();
  return {
    url: flow.url,
    async complete(code: string, signal: AbortSignal) {
      const grant = await flow.exchange(code);
      const response = await fetch(gmailRoot + "profile?fields=emailAddress", {
        headers: { Authorization: "Bearer " + grant.access_token }, redirect: "error", signal,
      });
      if (!response.ok) return "failed";
      const { emailAddress } = z.object({ emailAddress: z.email() }).parse(await response.json());
      if (initial && initial.account !== emailAddress) return "account";
      signal.throwIfAborted();
      const current = stored.load();
      if (initial?.grant !== current?.grant) return "failed";
      stored.save({ ...grant, account: emailAddress }, current);
      return "connected";
    },
  };
}

export async function accessGmail() {
  const grant = stored.load();
  if (!grant) throw new Error("Connect Gmail in Sync.");
  const fresh = await oauth(grant.client).ensureValidToken({ headless: true });
  if (fresh.grant !== grant.grant || gmailGrant()?.grant !== grant.grant) throw new Error("Gmail connection changed.");
  return fresh;
}

export function disconnectGmail() {
  const db = getAppStateDb();
  db.transaction(() => {
    if (getSyncSourceRow("gmail", db)?.enabled) upsertSyncSourcePatch("gmail", { enabled: false }, db);
    stored.clear();
    deleteSyncState(db, gmailCache);
    deleteSyncState(db, gmailRetry);
  }).immediate();
}
