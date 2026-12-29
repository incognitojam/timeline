import { bankMeta } from "@platforms/bank/meta";
import { IconAccountBalance } from "../../ui/icons";
import type { PlatformDisplay } from "../types";

export const bankDisplay: PlatformDisplay<typeof bankMeta> = { meta: bankMeta, icon: IconAccountBalance };
