import type { PlatformModule } from "../registry";
import { bankMeta } from "./meta";

export const bankPlatform: PlatformModule = {
  meta: bankMeta,
  loadSeeds: async () => [(await import("./seed")).bankSeed],
};
