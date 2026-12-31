import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import tailwindcss from "@tailwindcss/vite";
import Icons from "unplugin-icons/vite";
import { resolve } from "node:path";
import { GMAIL_REVIEW_API } from "../src/platforms/google/gmail/shared/search.ts";
import { DISCORD_SUBSCRIPTION, GOOGLE_MESSAGES_SUBSCRIPTION, WHATSAPP_SUBSCRIPTION, T3_API, T3_CALLBACK } from "../src/shared/t3-integration.ts";
import { GOOGLE_HEALTH_CONNECT, OAUTH_WEB_CALLBACK } from "../src/shared/oauth.ts";
import {
  MANUAL_ATTACHMENT_DESCRIPTION_PATH_PATTERN,
  MANUAL_ATTACHMENT_DESCRIPTION_TIMEOUT_MS,
} from "../src/shared/attachments.ts";

// No fallback port: guessing one would proxy to the installed service. Run
// `bun run dev` from the repository root, which sets TIMELINE_PORT.
const apiPort = process.env.TIMELINE_PORT ?? process.env.PORT;
const apiTarget =
  process.env.TIMELINE_API_TARGET ??
  process.env.API_HOST ??
  (apiPort === undefined ? undefined : `http://localhost:${apiPort}`);

export default defineConfig({
  plugins: [
    solid(),
    tailwindcss(),
    Icons({ compiler: "solid" }),
    {
      name: "warn-without-api",
      apply: "serve",
      configureServer(server) {
        if (apiTarget === undefined) {
          server.config.logger.warn(
            "No TIMELINE_PORT or API_HOST: /api is not proxied. Start the app with `bun run dev` from the repository root.",
          );
        }
      },
    },
    {
      name: "require-maptiler-key",
      apply: "build",
      configResolved(config) {
        if (!config.env.VITE_MAPTILER_API_KEY?.trim()) {
          throw new Error(
            "VITE_MAPTILER_API_KEY is required to build the web app. Set it in web/.env or the build environment.",
          );
        }
      },
    },
  ],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
      "@shared": resolve(import.meta.dirname, "../src/shared"),
      "@platforms": resolve(import.meta.dirname, "../src/platforms"),
    },
    dedupe: ["date-fns"],
  },
  server: {
    proxy: apiTarget === undefined ? undefined : {
      [MANUAL_ATTACHMENT_DESCRIPTION_PATH_PATTERN]: {
        target: apiTarget,
        changeOrigin: true,
        timeout: MANUAL_ATTACHMENT_DESCRIPTION_TIMEOUT_MS,
        proxyTimeout: MANUAL_ATTACHMENT_DESCRIPTION_TIMEOUT_MS,
      },
      // The callback must use the same browser-facing origin as the start request.
      [GMAIL_REVIEW_API]: { target: apiTarget, changeOrigin: false },
      [DISCORD_SUBSCRIPTION]: { target: apiTarget, changeOrigin: false },
      [GOOGLE_MESSAGES_SUBSCRIPTION]: { target: apiTarget, changeOrigin: false },
      [WHATSAPP_SUBSCRIPTION]: { target: apiTarget, changeOrigin: false },
      [T3_API]: { target: apiTarget, changeOrigin: false },
      [T3_CALLBACK]: { target: apiTarget, changeOrigin: false },
      [GOOGLE_HEALTH_CONNECT]: { target: apiTarget, changeOrigin: false },
      [OAUTH_WEB_CALLBACK]: { target: apiTarget, changeOrigin: false },
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        timeout: 120000, // 2 minutes for AI summary generation
      },
      "/status": {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
});
