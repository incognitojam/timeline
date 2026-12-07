import type { PlatformModule } from "../registry";
import { whatsappMeta } from "./meta";

export const whatsappPlatform: PlatformModule = {
  meta: whatsappMeta,
  loadSeeds: async () => [(await import("./seed")).whatsappSeed],
};
