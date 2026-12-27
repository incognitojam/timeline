import { z } from "zod";
import { chatAddress } from "../workspaces/t3-chats";

export const gmailDraft = z.object({
  purpose: z.string().min(1).max(160),
  query: z.string().min(1).max(320),
  t3: chatAddress,
}).strict();

export const gmailInput = gmailDraft.partial().extend({ pickup: z.uuid().optional() });
export type GmailSearchInput = z.infer<typeof gmailInput>;
