import {
  useNetworkSettings,
  useReleaseStatus,
  useServiceStatus,
  useTranscriptionKeySaver,
  useTranscriptionStatus,
  useUpdateNetworkSettings,
} from "../lib/queries";
import { A } from "@solidjs/router";
import { ROUTES } from "../lib/routes";
import { IconChevronRight, IconSearch, IconSettings, IconSettingsBackupRestore, IconT3Code } from "../ui/icons";
import NetworkSettingsCard from "./NetworkSettingsCard";
import ServiceVersionCard from "./ServiceVersionCard";
import ReleaseCard from "./ReleaseCard";
import TranscriptionSettingsCard from "./TranscriptionSettingsCard";

export default function SettingsView() {
  const statusQuery = useServiceStatus();
  const releaseQuery = useReleaseStatus();
  const networkQuery = useNetworkSettings();
  const updateNetwork = useUpdateNetworkSettings();
  const transcriptionQuery = useTranscriptionStatus();
  const saveTranscriptionKey = useTranscriptionKeySaver();

  return (
    <div class="h-full overflow-auto">
      <div class="mx-auto max-w-4xl px-4 pt-6 pb-12">
        <header class="mb-8 flex items-start gap-3">
          <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm bg-secondary text-secondary-foreground">
            <IconSettings class="h-5 w-5" aria-hidden />
          </span>
          <div class="min-w-0">
            <h1 class="font-display text-2xl font-medium">Settings</h1>
            <p class="mt-1 text-sm text-muted-foreground">
              Configuration and build details for this Timeline instance.
            </p>
          </div>
        </header>

        <div class="space-y-10">
          <section
            aria-labelledby="settings-version-heading"
            class="grid gap-4 border-t border-border pt-6 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] md:gap-8"
          >
            <div class="min-w-0">
              <h2 id="settings-version-heading" class="text-sm font-medium text-foreground">
                Version &amp; build
              </h2>
              <p class="mt-1 text-xs text-muted-foreground">
                The build this Timeline service is running, and where it came from.
              </p>
            </div>

            <div class="min-w-0">
              <ServiceVersionCard
                service={statusQuery.isPending ? null : statusQuery.data?.service ?? null}
                isError={statusQuery.isError}
              />
            </div>
          </section>
          <section
            aria-labelledby="settings-network-heading"
            class="grid gap-4 border-t border-border pt-6 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] md:gap-8"
          >
            <div class="min-w-0">
              <h2 id="settings-network-heading" class="text-sm font-medium text-foreground">Network</h2>
              <p class="mt-1 text-xs text-muted-foreground">Wi-Fi networks that scheduled syncs can avoid, such as phone hotspots.</p>
            </div>
            <NetworkSettingsCard
              settings={networkQuery.isPending ? undefined : networkQuery.data}
              loadError={networkQuery.error}
              saving={updateNetwork.isPending}
              saveError={updateNetwork.error}
              onSave={(settings) => updateNetwork.mutateAsync(settings)}
            />
          </section>
          <section
            aria-labelledby="settings-integrations-heading"
            class="grid gap-4 border-t border-border pt-6 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] md:gap-8"
          >
            <h2 id="settings-integrations-heading" class="text-sm font-medium">Integrations</h2>
            <A href={ROUTES.T3_INTEGRATION}
              class="flex items-center gap-3 rounded-lg border border-border bg-card p-4 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
              <IconT3Code class="size-6 shrink-0 text-primary" aria-hidden />
              <span class="flex-1 text-sm font-medium">
                T3 Code
                <span class="mt-1 block text-xs font-normal text-muted-foreground">
                  Add Claude and Memory projects to T3 with Timeline MCP.
                </span>
              </span>
              <IconChevronRight class="size-5 shrink-0 text-muted-foreground" aria-hidden />
            </A>
          </section>
          <section
            aria-labelledby="settings-storage-heading"
            class="grid gap-4 border-t border-border pt-6 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] md:gap-8"
          >
            <h2 id="settings-storage-heading" class="text-sm font-medium">Storage</h2>
            <div class="grid gap-3">
              <A href={ROUTES.BACKUPS}
                class="flex items-center gap-3 rounded-lg border border-border bg-card p-4 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                <IconSettingsBackupRestore class="size-6 shrink-0 text-primary" aria-hidden />
                <span class="flex-1 text-sm font-medium">
                  Backups
                  <span class="mt-1 block text-xs font-normal text-muted-foreground">
                    Check database backups and media uploads.
                  </span>
                </span>
                <IconChevronRight class="size-5 shrink-0 text-muted-foreground" aria-hidden />
              </A>
              <A href={ROUTES.INDEXING}
                class="flex items-center gap-3 rounded-lg border border-border bg-card p-4 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                <IconSearch class="size-6 shrink-0 text-primary" aria-hidden />
                <span class="flex-1 text-sm font-medium">
                  Indexing
                  <span class="mt-1 block text-xs font-normal text-muted-foreground">
                    Check search embeddings and image descriptions.
                  </span>
                </span>
                <IconChevronRight class="size-5 shrink-0 text-muted-foreground" aria-hidden />
              </A>
            </div>
          </section>
          <section
            aria-labelledby="settings-transcription-heading"
            class="grid gap-4 border-t border-border pt-6 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] md:gap-8"
          >
            <div class="min-w-0">
              <h2 id="settings-transcription-heading" class="text-sm font-medium text-foreground">Transcription</h2>
              <p class="mt-1 text-xs text-muted-foreground">ElevenLabs Scribe, for transcribing call recordings.</p>
            </div>
            <TranscriptionSettingsCard
              status={transcriptionQuery.isPending ? undefined : transcriptionQuery.data}
              loadError={transcriptionQuery.error}
              onSaveKey={saveTranscriptionKey}
            />
          </section>
          <section
            aria-labelledby="settings-releases-heading"
            class="grid gap-4 border-t border-border pt-6 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] md:gap-8"
          >
            <div class="min-w-0">
              <h2 id="settings-releases-heading" class="text-sm font-medium text-foreground">Updates &amp; changes</h2>
              <p class="mt-1 text-xs text-muted-foreground">Release notes and downloads for Timeline for macOS.</p>
            </div>
            <ReleaseCard
              status={releaseQuery.isPending ? undefined : releaseQuery.data}
              error={releaseQuery.error}
              checking={releaseQuery.isFetching}
              onCheck={() => { void releaseQuery.refetch(); }}
            />
          </section>
        </div>
      </div>
    </div>
  );
}
