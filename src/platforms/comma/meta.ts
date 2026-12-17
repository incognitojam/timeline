import type { PlatformMeta } from "../types";

export const commaMeta = {
  id: "comma",
  color: "#0d9488",
  sources: [{ id: "comma", label: "comma.ai", eventTypes: ["drive"] }],
} as const satisfies PlatformMeta;
