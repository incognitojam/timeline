import type { PlatformMeta } from "../types";

export const steamMeta = {
  id: "steam",
  color: "#66c0f4",
  sources: [
    {
      id: "steam",
      label: "Steam",
      traits: { session: { gapMinutes: 30 } },
      eventTypes: ["steam:achievement", "steam:game:added", "steam:session"],
    },
    {
      id: "steam-friends",
      label: "Steam Friends",
      traits: { defaultHidden: true },
      legacyEventTypes: ["steam:achievement:friend", "steam:session:friend"],
    },
  ],
  identityPlatforms: ["steam"],
} as const satisfies PlatformMeta;
