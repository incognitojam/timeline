export const GMAIL_CONNECT = "/api/sync/sources/gmail/connect";
export const GOOGLE_HEALTH_CONNECT = "/api/sync/sources/google-health/connect";
export const OAUTH_WEB_CALLBACK = "/oauth/callback";

export const MAX_OAUTH_CLIENT_BYTES = 16 * 1024;

export interface GoogleHealthConnectionInfo {
  webConnected: boolean;
  newPermissions: boolean;
  workoutRoutes: boolean;
}
