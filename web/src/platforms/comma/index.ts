import { commaMeta } from "@platforms/comma/meta";
import { IconDirectionsCar } from "../../ui/icons";
import type { PlatformDisplay } from "../types";

export const commaDisplay: PlatformDisplay<typeof commaMeta> = { meta: commaMeta, icon: IconDirectionsCar };
