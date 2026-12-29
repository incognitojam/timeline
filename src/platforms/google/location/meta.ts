import type { PlatformSource } from "../../types";

export const TIMELINE_UPLOAD_LIMIT = 512 * 1024 * 1024;

export const locationSources = [
  {
    id: "google-location",
    label: "Google Location",
    eventTypes: ["location:visit", "location:transit"],
  },
  {
    id: "google-timeline",
    label: "Google Timeline",
  },
  {
    id: "google-location-sharing",
    label: "Google Location Sharing",
    traits: { defaultHidden: true },
    legacyEventTypes: ["location:shared"],
  },
] as const satisfies readonly PlatformSource[];
