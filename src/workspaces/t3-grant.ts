import { z } from "zod";
import { getSecret } from "../config/secrets";

export const T3_AGENT_KEY = "t3-timeline-mcp";

export function agentGrant() {
  const value = getSecret(T3_AGENT_KEY);
  if (!value) return;
  try {
    return z.object({ port: z.int().min(1).max(65535), token: z.string().regex(/^tlm_[\w-]+$/) }).parse(JSON.parse(value));
  } catch {
    throw new Error("Invalid T3 Code agent credential");
  }
}
