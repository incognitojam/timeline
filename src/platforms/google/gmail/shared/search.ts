import type { T3Target } from "../../../../shared/t3-integration";
import type { GmailMessage } from "./preview";

export const GMAIL_SEARCH_TOOL = "request_gmail_search";
export const GMAIL_REVIEW_API = "/api/gmail/review";
export const GMAIL_REVIEW_ACTIONS = ["review", "sendOnce", "search", "preview", "decline", "share", "follow"] as const;
export type GmailReviewAction = typeof GMAIL_REVIEW_ACTIONS[number];
export const GMAIL_SEARCH_LIMIT = 10;

export type GmailExcerpt = Pick<GmailMessage, "from" | "subject" | "excerpt"> & { date: string };

export interface GmailBody { id: string; text: string; truncated: boolean }

export interface GmailReview {
  purpose: string;
  query: string;
  account: string;
  id: string;
  connection?: string;
  target?: T3Target & { environmentId: string };
  expires: number;
  results?: { items: (GmailExcerpt & { id: string; body?: GmailBody | null })[]; more: boolean };
}

export const GMAIL_SUBSCRIPTIONS = "/api/gmail/subscriptions";
export interface GmailOption {
  id: string;
  subject: string;
  from: string;
}
export interface GmailSubscription {
  id: string;
  subject: string;
  target: T3Target;
  lastAccepted: string | null;
  problem: string | null;
}
