import { type BackupJobStatus, type BackupRunNote, HISTORY_RETENTION } from "@shared/backup-status";
import { A } from "@solidjs/router";
import { createQuery } from "@tanstack/solid-query";
import { Index, Show } from "solid-js";
import { fetchBackupStatus } from "../lib/api";
import { formatFileSize } from "../lib/format";
import { ROUTES } from "../lib/routes";
import { IconChevronLeft, IconChevronRight, IconImage, IconSettingsBackupRestore } from "../ui/icons";

const jobs = {
  backup: { name: "Timeline history · Folder", detail: "Events, contacts, transcripts and media references" },
  "backup-app-state": { name: "App state · Folder", detail: "Settings, memories and sync progress" },
  "backup-history": { name: "Timeline history · R2", detail: "Encrypted snapshots with restic and weekly restore checks" },
  "backup-offsite": { name: "App state · R2", detail: "Encrypted offsite copy of app state only" },
};

const states = {
  unconfigured: "Not set up",
  disabled: "Off",
  "scheduler-off": "Scheduler off",
  "r2-off": "R2 off on host",
  invalid: "Check settings",
  pending: "No success logged",
  failed: "Last run failed",
  overdue: "Overdue",
  recent: "Recent",
};

function backupSize(bytes: number | null) {
  if (bytes === null) return null;
  if (bytes === 0) return "<1 MB";
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : formatFileSize(bytes);
}

function BackupTime(props: { at: string }) {
  return <time datetime={props.at}>{new Date(props.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>;
}

function RunLine(props: { label: string; run: BackupRunNote | null }) {
  return (
    <Show when={props.run}>
      {run => (
        <p class="mt-1 text-xs break-words tabular-nums">
          {props.label} <BackupTime at={run().at} />
          <Show when={run().reason}>{reason => <>: {reason()}</>}</Show>
        </p>
      )}
    </Show>
  );
}

function BackupRow(props: { job: BackupJobStatus }) {
  const job = () => props.job;
  const setup = () => ["unconfigured", "disabled", "invalid"].includes(job().state);
  return (
    <A href={`/sync/${job().source}${setup() ? "?tab=settings" : ""}`}
      class="flex items-center gap-2 p-4 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3 class="font-medium">{jobs[job().source].name}</h3>
          <span class="text-xs font-medium" classList={{
            "text-destructive": job().state === "failed" || job().state === "overdue",
            "text-green-700 dark:text-green-400": job().state === "recent",
            "text-primary": job().interval === null || job().state === "pending",
          }}>{job().state === "failed" && job().skip ? "Failing" : states[job().state]}</span>
        </div>
        <p class="mt-1 text-xs text-muted-foreground">{jobs[job().source].detail}</p>
        <Show when={job().state === "r2-off"}>
          <p class="mt-1 text-xs">Enable [backup.r2] in config.toml on the host to use this job.</p>
        </Show>
        <Show when={job().state === "scheduler-off"}>
          <p class="mt-1 text-xs">The host scheduler is off. This job is enabled.</p>
        </Show>
        <Show when={job().lastSuccess} fallback={
          <Show when={job().state === "overdue"}><p class="mt-3 text-xs">No successful backup logged</p></Show>
        }>
          {last => (
            <p class="mt-3 text-xs tabular-nums">
              Last backup <BackupTime at={last().at} />
              <Show when={backupSize(last().sizeBytes)}>{size => <span class="whitespace-nowrap"> · {size()}</span>}</Show>
            </p>
          )}
        </Show>
        <RunLine label={job().skip ? "Last failed" : "Last run failed"} run={job().failure} />
        <RunLine label="Last run skipped" run={job().skip} />
        <Show when={job().interval}>
          {interval => (
            <p class="mt-1 text-xs text-muted-foreground">
              {interval() === "1d" ? "Daily" : `Every ${interval()}`}
              <Show when={job().source === "backup-history"}>
                {" · Keep "}{HISTORY_RETENTION.daily} daily, {HISTORY_RETENTION.weekly} weekly and {HISTORY_RETENTION.monthly} monthly
              </Show>
              <Show when={job().keepCount}>{count => <> · Keep {count()} {count() === 1 ? "copy" : "copies"}</>}</Show>
            </p>
          )}
        </Show>
      </div>
      <IconChevronRight class="size-5 shrink-0 text-muted-foreground" aria-hidden />
    </A>
  );
}

export default function BackupsView() {
  const query = createQuery(() => ({
    queryKey: ["backupStatus"],
    queryFn: ({ signal }) => fetchBackupStatus(signal),
    retry: false,
    networkMode: "always",
    refetchOnReconnect: "always",
    gcTime: 0,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  }));

  return (
    <div class="h-full overflow-auto">
      <div class="mx-auto max-w-3xl space-y-6 px-4 pt-6 pb-12 text-sm">
        <A href={ROUTES.SETTINGS} class="inline-flex items-center gap-1 text-primary hover:underline">
          <IconChevronLeft class="size-4" aria-hidden /> Settings
        </A>
        <header class="flex items-center gap-3">
          <span class="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <IconSettingsBackupRestore class="size-6" aria-hidden />
          </span>
          <h1 class="font-display text-2xl font-medium">Backups</h1>
        </header>
        <Show when={query.isError}>
          <p role="alert" class="text-destructive">
            Couldn’t load backup status.{" "}
            <button type="button" class="text-primary underline" onClick={() => void query.refetch()}>Try again</button>
          </p>
        </Show>
        <Show when={!query.isError && query.data}>
          {data => (
            <>
              <section aria-labelledby="database-backups">
                <h2 id="database-backups" class="mb-2 font-medium">Database backups</h2>
                <div class="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
                  <Index each={data().jobs}>{job => <BackupRow job={job()} />}</Index>
                </div>
                <p class="mt-2 text-xs leading-relaxed text-muted-foreground">
                  Only Timeline history on R2 includes automatic restore checks. Save host settings, credentials and the R2 backup key separately. After restoring app state, reconnect OAuth accounts.
                </p>
              </section>
              <section aria-labelledby="media-backups">
                <h2 id="media-backups" class="mb-2 font-medium">Media</h2>
                <div class="flex items-start gap-3 rounded-lg border border-border bg-card p-4">
                  <IconImage class="size-5 shrink-0 text-primary" aria-hidden />
                  <div>
                    <p class="font-medium">Encrypted R2 uploads are {data().mediaR2Enabled ? "on" : "off"}</p>
                    <p class="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {data().mediaR2Enabled
                        ? "Timeline uploads new files. Older files may only exist on the host."
                        : "Timeline isn’t uploading new photos, recordings or attachments to R2."}
                      {" "}To restore media, keep the Timeline history database and your media encryption key.
                    </p>
                  </div>
                </div>
              </section>
            </>
          )}
        </Show>
      </div>
    </div>
  );
}
