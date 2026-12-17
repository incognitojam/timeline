import { t3codeMeta } from "@platforms/t3code/meta";
import { IconT3Code } from "../../ui/icons";
import type { PlatformDisplay } from "../types";

export const t3codeDisplay: PlatformDisplay<typeof t3codeMeta> = { meta: t3codeMeta, icon: IconT3Code };
