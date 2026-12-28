export const BACKUP_SOURCES = ["backup", "backup-app-state", "backup-offsite", "backup-history"] as const;
export const HISTORY_RETENTION = { daily: 7, weekly: 4, monthly: 3 };

export interface BackupRunNote {
  at: string;
  reason: string | null;
}

export interface BackupJobStatus {
  source: (typeof BACKUP_SOURCES)[number];
  state: "unconfigured" | "disabled" | "scheduler-off" | "r2-off" | "invalid" | "pending" | "failed" | "overdue" | "recent";
  interval: string | null;
  keepCount: number | null;
  lastSuccess: { at: string; sizeBytes: number | null } | null;
  /** An active job's latest completed run, when it failed. Later skips and interrupted runs leave it in place. */
  failure: BackupRunNote | null;
  /** An active job's latest run, when it was skipped, passing over interrupted runs. */
  skip: BackupRunNote | null;
  /** When an active job passed its deadline for a successful backup. */
  overdueSince: string | null;
}

export interface BackupStatus {
  jobs: BackupJobStatus[];
  mediaR2Enabled: boolean;
}
