import { ampMeta } from "@platforms/amp/meta";
import { IconAmp } from "../../ui/icons";
import type { PlatformDisplay } from "../types";

export const ampDisplay: PlatformDisplay<typeof ampMeta> = { meta: ampMeta, icon: IconAmp };
