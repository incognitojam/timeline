/** Every OAuth token's name in the secret store, and its sync_state key in earlier builds. */
export const OAUTH_TOKEN_KEYS = ["google-health", "monzo", "spotify", "swarm", "thriva", "trakt"] as const;
export type OAuthTokenKey = (typeof OAUTH_TOKEN_KEYS)[number];
