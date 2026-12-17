import type { PlatformModule } from "../registry";
import { commaMeta } from "./meta";
import { commaSyncSource } from "./sync";

export const commaPlatform: PlatformModule = {
  meta: commaMeta,
  syncSources: [commaSyncSource],
  loadSeeds: async () => [(await import("./seed")).commaSeed],
};
