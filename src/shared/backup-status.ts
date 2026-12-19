export const BACKUP_SOURCES = ["backup", "backup-app-state", "backup-offsite", "backup-history"] as const;
export const HISTORY_RETENTION = { daily: 7, weekly: 4, monthly: 3 };

export interface BackupJobStatus {
  source: (typeof BACKUP_SOURCES)[number];
  state: "unconfigured" | "disabled" | "scheduler-off" | "r2-off" | "invalid" | "pending" | "failed" | "overdue" | "recent";
  interval: string | null;
  keepCount: number | null;
  lastSuccess: { at: string; sizeBytes: number | null } | null;
}

export interface BackupStatus {
  jobs: BackupJobStatus[];
  mediaR2Enabled: boolean;
}
