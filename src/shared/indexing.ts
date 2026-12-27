export interface IndexJob {
  state: "off" | "scheduler-off" | "running" | "failed" | "enabled" | "power" | "network" | "vision" | "deferred" | "invalid" | "unconfigured";
  lastRun: string | null;
}

interface IndexedImages {
  indexed: number;
  missing: number;
  failed: number;
}

export interface IndexingStatus {
  embeddings: IndexJob;
  descriptions: IndexJob;
  msPerDescription: number | null;
  indexImages: boolean;
  windowSource: string | null;
  totals: IndexedImages & {
    texts: number;
    windows: number;
  } | null;
  checked: number | null;
  changed: number | null;
  remaining: number | null;
  windowProgress: { pending: number; caughtUp: boolean } | null;
  imageProgress: IndexedImages & { remaining: number } | null;
  imagesRemaining: number | null;
}
