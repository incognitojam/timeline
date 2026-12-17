import { thrivaMeta } from "@platforms/thriva/meta";
import { IconThriva } from "../../ui/icons";
import type { PlatformDisplay } from "../types";

export const thrivaDisplay: PlatformDisplay<typeof thrivaMeta> = { meta: thrivaMeta, icon: IconThriva };
