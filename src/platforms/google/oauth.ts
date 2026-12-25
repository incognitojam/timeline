import { z } from "zod";

export const googleClientConfig = z.object({
  client_id: z.string().trim().min(1),
  client_secret: z.string().trim().min(1),
});

export const webClientFile = z.object({
  web: googleClientConfig.extend({ client_id: z.string().trim().regex(/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/) }),
});

export const googleOAuth = {
  authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  authMethod: "body",
  contentType: "form",
  pkce: true,
  // Google requires offline access and consent to issue a refresh token.
  extraAuthParams: { access_type: "offline", prompt: "consent" },
} as const;
