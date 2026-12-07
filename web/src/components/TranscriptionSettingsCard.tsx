import { Match, Show, Switch } from "solid-js";
import type { TranscriptionStatus } from "../lib/api";
import { SecretField } from "./SyncSourceConfigurationForm";

const CREATE_KEY_URL = "https://elevenlabs.io/app/developers/api-keys";

const ROW = "grid grid-cols-1 gap-3 px-4 py-3 sm:grid-cols-[minmax(12rem,1fr)_minmax(12rem,auto)] sm:items-center sm:gap-6";

function keyDescription(key: TranscriptionStatus["key"]) {
  return (
    <>
      {keySource(key)}{" "}
      <a class="underline hover:text-foreground" href={CREATE_KEY_URL} target="_blank" rel="noopener noreferrer">Create a key</a>{" "}
      with Speech to Text and User read access.
    </>
  );
}

function keySource(key: TranscriptionStatus["key"]) {
  switch (key.source) {
    case "environment":
      return <>{key.description} Set in the environment file. Remove <span class="font-mono">{key.name}</span> there to change it here.</>;
    case "store":
      return <>{key.description} Set {new Date(key.updatedAt ?? "").toLocaleDateString()}.</>;
    default:
      return <>{key.description} Not set.</>;
  }
}

/** The ElevenLabs key, write-only, and the plan's credits left. */
export default function TranscriptionSettingsCard(props: {
  status: TranscriptionStatus | undefined;
  loadError: Error | null;
  onSaveKey: (name: string, value: string | null) => Promise<void>;
}) {
  return (
    <div class="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
      <Show
        when={props.status}
        fallback={
          <p role={props.loadError ? "alert" : undefined} class={`p-4 text-xs ${props.loadError ? "text-destructive" : "text-muted-foreground"}`}>
            {props.loadError?.message ?? "Loading…"}
          </p>
        }
      >
        {(status) => (
          <>
            <div class={ROW}>
              <SecretField
                id="settings-transcription-key"
                label={status().key.label}
                description={keyDescription(status().key)}
                source={status().key.source}
                canSet
                disabled={false}
                onSave={(value) => props.onSaveKey(status().key.name, value)}
              />
            </div>
            <div class={ROW}>
              <div class="min-w-0">
                <div class="text-sm font-medium">Credits left</div>
                <div class="mt-0.5 text-xs text-muted-foreground">
                  <Show when={status().balance?.resetsAt} fallback="This billing period on your ElevenLabs plan.">
                    {(resetsAt) => <>Resets {new Date(resetsAt()).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}.</>}
                  </Show>
                </div>
              </div>
              <div class="text-sm sm:justify-self-end">
                <Switch fallback={<span class="text-muted-foreground">Set a key to see them</span>}>
                  <Match when={status().balance}>
                    {(balance) => (
                      <span class="tabular-nums">
                        <span class="font-medium">{balance().remaining.toLocaleString()}</span>
                        <span class="text-muted-foreground"> of {balance().limit.toLocaleString()}</span>
                      </span>
                    )}
                  </Match>
                  <Match when={status().balanceError}>
                    {(error) => <span role="alert" class="text-xs text-destructive">{error()}</span>}
                  </Match>
                </Switch>
              </div>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}
