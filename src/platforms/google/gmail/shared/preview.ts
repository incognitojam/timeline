export const gmailCache = "gmail-preview";
export const GMAIL_DAYS = 30;
export const GMAIL_THREADS = 30;

export interface GmailMessage {
  time: string;
  subject: string;
  from: string;
  to: string[];
  sent: boolean;
  excerpt: string;
}

export interface GmailThread {
  id: string;
  subject: string;
  messages: GmailMessage[];
}

export interface GmailPreview {
  syncedAt: string | null;
  threads: GmailThread[];
}
