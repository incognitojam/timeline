import type { PlatformModule } from "../registry";
import { spotifyMeta } from "./meta";
import { spotifySyncSource } from "./sync";
import { spotifyPlaylistsSyncSource } from "./sync-playlists";

export const spotifyPlatform: PlatformModule = {
  meta: spotifyMeta,
  syncSources: [spotifySyncSource, spotifyPlaylistsSyncSource],
  loadSeeds: async () => [(await import("./seed")).spotifySeed],
};
