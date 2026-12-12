import type { PlatformMeta } from "../types";

export const pixelRecorderMeta = {
  id: "pixel-recorder",
  color: "#ce473a",
  sources: [
    {
      id: "pixel-recorder",
      label: "Pixel Recorder",
      traits: { corpus: true },
      eventTypes: ["recording:pixel"],
    },
  ],
} as const satisfies PlatformMeta;
