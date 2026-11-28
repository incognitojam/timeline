import type { PlatformMeta } from "../types";

export const discordMeta = {
  id: "discord",
  color: "#5865F2",
  sources: [
    {
      id: "discord",
      label: "Discord",
      traits: { conversation: "social", corpus: true },
      eventTypes: [
        "message:dm",
        "message:dm:attachment",
        "message:dm:call",
        "message:dm:forward",
        "message:dm:poll",
        "message:dm:sticker",
        "message:group",
        "message:group:attachment",
        "message:group:call",
        "message:group:forward",
        "message:group:poll",
        "message:group:sticker",
        "message:guild",
        "message:guild:attachment",
        "message:guild:call",
        "message:guild:forward",
        "message:guild:poll",
        "message:guild:sticker",
      ],
    },
    {
      // A sync source only: its events are stored under `discord`.
      id: "discord-dms",
      label: "Discord DMs",
    },
    {
      // A sync source only: its events are stored under `discord`.
      id: "discord-servers",
      label: "Discord Servers",
    },
  ],
  identityPlatforms: ["discord"],
} as const satisfies PlatformMeta;
