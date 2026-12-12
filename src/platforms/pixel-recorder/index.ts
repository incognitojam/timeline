import type { PlatformModule } from "../registry";
import { pixelRecorderMeta } from "./meta";

export const pixelRecorderPlatform: PlatformModule = {
  meta: pixelRecorderMeta,
  loadSeeds: async () => [(await import("./seed")).pixelRecorderSeed],
};
