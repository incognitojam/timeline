import { whatsappMeta } from "@platforms/whatsapp/meta";
import { IconWhatsApp } from "../../ui/icons";
import type { PlatformDisplay } from "../types";

export const whatsappDisplay: PlatformDisplay<typeof whatsappMeta> = { meta: whatsappMeta, icon: IconWhatsApp };
