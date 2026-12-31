import type { PlatformMeta } from "../types";

export const whatsappMeta = {
  id: "whatsapp",
  color: "#25D366",
  sources: [
    {
      id: "whatsapp",
      label: "WhatsApp",
      traits: { conversation: "social", phoneIdentity: true, corpus: true },
      eventTypes: ["message:dm", "message:group", "message:dm:call"],
    },
    { id: "whatsapp-mac", label: "WhatsApp for Mac" },
  ],
  // `whatsapp:lid:<id>` for people the phone knows only by their privacy id.
  identityPlatforms: ["whatsapp"],
} as const satisfies PlatformMeta;
