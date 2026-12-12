import { pixelRecorderMeta } from "@platforms/pixel-recorder/meta";
import { IconRecordVoiceOver } from "../../ui/icons";
import type { PlatformDisplay } from "../types";

export const pixelRecorderDisplay: PlatformDisplay<typeof pixelRecorderMeta> = { meta: pixelRecorderMeta, icon: IconRecordVoiceOver };
