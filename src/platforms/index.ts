import { amexPlatform } from "./amex";
import { ampPlatform } from "./amp";
import { bankPlatform } from "./bank";
import { callRecordingsPlatform } from "./call-recordings";
import { chatgptPlatform } from "./chatgpt";
import { claudePlatform } from "./claude";
import { claudeCodePlatform } from "./claude-code";
import { codexPlatform } from "./codex";
import { commaPlatform } from "./comma";
import { conductorPlatform } from "./conductor";
import { discordPlatform } from "./discord";
import { facebookPlatform } from "./facebook";
import { githubPlatform } from "./github";
import { googlePlatform } from "./google";
import { googleMessagesPlatform } from "./google-messages";
import { instagramPlatform } from "./instagram";
import { linkedinPlatform } from "./linkedin";
import { minecraftPlatform } from "./minecraft";
import { monzoPlatform } from "./monzo";
import { opencodePlatform } from "./opencode";
import { phonePlatform } from "./phone";
import { pixelRecorderPlatform } from "./pixel-recorder";
import { recallPlatform } from "./recall";
import { redditPlatform } from "./reddit";
import { skypePlatform } from "./skype";
import { spotifyPlatform } from "./spotify";
import { steamPlatform } from "./steam";
import { swarmPlatform } from "./swarm";
import { t3codePlatform } from "./t3code";
import { thrivaPlatform } from "./thriva";
import { traktPlatform } from "./trakt";
import { jellyfinPlatform } from "./jellyfin";
import { wakatimePlatform } from "./wakatime";
import { whatsappPlatform } from "./whatsapp";
import type { PlatformModule } from "./registry";

/** Server-only list of platforms, in the same order as `PLATFORM_METAS` in `metas.ts`. */
export const PLATFORMS: readonly PlatformModule[] = [
  discordPlatform,
  googleMessagesPlatform,
  monzoPlatform,
  traktPlatform,
  jellyfinPlatform,
  swarmPlatform,
  wakatimePlatform,
  githubPlatform,
  claudeCodePlatform,
  ampPlatform,
  thrivaPlatform,
  googlePlatform,
  opencodePlatform,
  spotifyPlatform,
  conductorPlatform,
  t3codePlatform,
  codexPlatform,
  steamPlatform,
  facebookPlatform,
  instagramPlatform,
  skypePlatform,
  phonePlatform,
  pixelRecorderPlatform,
  linkedinPlatform,
  redditPlatform,
  claudePlatform,
  chatgptPlatform,
  minecraftPlatform,
  amexPlatform,
  bankPlatform,
  recallPlatform,
  callRecordingsPlatform,
  whatsappPlatform,
  commaPlatform,
];
