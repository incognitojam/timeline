import type { PlatformModule } from "../registry";
import { whatsappMeta } from "./meta";
import { whatsappMacSyncSource } from "./sync";

export const whatsappPlatform: PlatformModule = {
  meta: whatsappMeta,
  syncSources: [whatsappMacSyncSource],
  loadSeeds: async () => [(await import("./seed")).whatsappSeed],
};
