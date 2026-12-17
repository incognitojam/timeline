import { UNKNOWN_SERVER_NAME } from "@platforms/discord/shared/server-name";
import {
  GUILD_SYNC_MODES,
  GUILD_TIMELINE_MODES,
  type GuildSyncMode,
  type GuildTimelineMode,
  isGuildTimelineMode,
} from "@platforms/discord/shared/sync-mode";
import { A, useBeforeLeave } from "@solidjs/router";
import { createForm } from "@tanstack/solid-form";
import { createEffect, createMemo, createSignal, For, type JSX, Match, on, onCleanup, Show, Switch, untrack } from "solid-js";
import {
  type DiscordServerPreferences,
  type SyncSourceConfigField,
  SyncSourceConfigurationError,
  type SyncSourceInfo,
  type SyncSourceSecretInfo,
} from "../lib/api";
import {
  buildConfigurationPatch,
  canRemoveSettingOverride,
  type ConfigurationDraftValue,
  discordServerSettings,
  serverFieldPath,
  type ConfigurationFieldPath,
  draftFromSource,
  effectiveDraftValue,
  formattedSettingDefault,
  hasDraftValue,
  hasSettingDefault,
  isInvalidStoredOverride,
  numberSettingError,
  selectSegments,
  settingDefaultActionLabel,
  settingsFieldPath,
  sourceFingerprint,
  stringDraft,
} from "../lib/sync-source-draft";
import { useDiscordServers, useSyncSourceSecretSaver, useUpdateSyncSourceConfiguration } from "../lib/queries";
import { getSourceColorStyle } from "../lib/source-styles";
import SegmentedControl from "../ui/SegmentedControl";

interface SyncSourceConfigurationFormProps {
  source: SyncSourceInfo;
}

interface ActiveSubmission {
  id: number;
  sourceEpoch: number;
}

function settingDescription(
  field: SyncSourceConfigField,
  draft: ConfigurationDraftValue
): JSX.Element | undefined {
  if (!hasSettingDefault(field)) return field.description;
  const defaultLabel = draft === null
    ? "Using default, "
    : isInvalidStoredOverride(draft)
      ? "Invalid stored override · Default is "
      : "Default is ";
  return (
    <>
      {field.description}
      <span class="text-muted-foreground/80">
        {field.description ? " · " : ""}{defaultLabel}
        <span class="font-mono text-foreground/80">{formattedSettingDefault(field)}</span>
      </span>
    </>
  );
}

const SERVER_SYNC_LABELS: Record<GuildSyncMode, string> = { frequent: "Frequent", normal: "Normal", off: "Off" };
const SERVER_TIMELINE_LABELS: Record<GuildTimelineMode, string> = {
  all: "All conversations",
  participating: "When I post",
  never: "Never",
};

function serverChanged(draft: DiscordServerPreferences | undefined, saved: DiscordServerPreferences) {
  return draft?.sync !== saved.sync || draft.timeline !== saved.timeline;
}

function changeError(error: unknown): string | null {
  return typeof error === "string" ? error : null;
}

export function ConfigurationRow(props: {
  changed: boolean;
  source: string;
  align?: "center" | "start";
  children: JSX.Element;
}) {
  // Keep the field subtree mounted while its reactive bindings update.
  const content = untrack(() => props.children);
  return (
    <div
      class={`relative grid grid-cols-1 gap-3 px-4 py-3 sm:grid-cols-[minmax(12rem,1fr)_minmax(12rem,auto)] sm:gap-6 ${props.align === "start" ? "sm:items-start" : "sm:items-center"}`}
      style={getSourceColorStyle(props.source)}
    >
      <Show when={props.changed}>
        <span
          aria-hidden="true"
          class="absolute inset-y-2 left-0 w-0.5 rounded-r bg-[var(--source-color)]"
        />
      </Show>
      {content}
    </div>
  );
}

export function SettingRowLabel(props: {
  label: string;
  description?: JSX.Element;
  showRequired: boolean;
  error: string | null;
  errorId?: string;
  for?: string;
}) {
  return (
    <div class="min-w-0">
      <Show
        when={props.for}
        fallback={<div class="text-sm font-medium">{props.label}</div>}
      >
        {(id) => <label class="text-sm font-medium" for={id()}>{props.label}</label>}
      </Show>
      <Show when={props.description || props.showRequired}>
        <div class="mt-0.5 text-xs text-muted-foreground">
          <Show when={props.description}>{(description) => <>{description()}</>}</Show>
          <Show when={props.showRequired}>
            <span class="text-muted-foreground/70">{props.description ? " · " : ""}Required</span>
          </Show>
        </div>
      </Show>
      <Show when={props.error}>
        {(message) => (
          <div id={props.errorId} role="alert" class="mt-1 text-xs text-destructive">
            {message()}
          </div>
        )}
      </Show>
    </div>
  );
}

export function StagedToggle(props: {
  label: string;
  checked: boolean;
  disabled: boolean;
  invalid?: boolean;
  describedBy?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={props.label}
      aria-checked={props.checked}
      aria-invalid={props.invalid || undefined}
      aria-describedby={props.describedBy}
      disabled={props.disabled}
      class="inline-flex w-fit items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm transition-colors enabled:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      onClick={() => props.onChange(!props.checked)}
    >
      <span
        aria-hidden="true"
        class={`relative h-4 w-7 rounded-full transition-colors ${props.checked ? "bg-primary" : "bg-muted"}`}
      >
        <span
          class={`absolute left-0 top-0.5 h-3 w-3 rounded-full transition-transform motion-reduce:transition-none ${props.checked ? "translate-x-3.5 bg-primary-foreground" : "translate-x-0.5 bg-muted-foreground"}`}
        />
      </span>
      <span class="min-w-5 text-left">{props.checked ? "On" : "Off"}</span>
    </button>
  );
}

function RemoveOverrideButton(props: {
  label: string;
  fieldLabel: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`${props.label} for ${props.fieldLabel}`}
      class="text-xs text-muted-foreground underline-offset-2 transition-colors enabled:hover:text-foreground enabled:hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.label}
    </button>
  );
}

export const secondaryButtonClass =
  "rounded-sm border border-border px-2.5 py-1 text-sm transition-colors enabled:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

function boundOrigin(source: SyncSourceInfo, secret: SyncSourceSecretInfo): string | null {
  const value = secret.boundTo === undefined ? undefined : source.settings[secret.boundTo];
  if (typeof value !== "string") return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function secretDescription(secret: SyncSourceSecretInfo, boundLabel: string | undefined, boundEdited: boolean): JSX.Element {
  const detail = () => {
    if (secret.source === "environment") {
      return <>Set in the environment file. Remove <span class="font-mono">{secret.name}</span> there to change it here.</>;
    }
    if (boundEdited) return <>Save the {boundLabel ?? "server"} change first.</>;
    if (secret.source === "store") {
      return (
        <>
          Set {new Date(secret.updatedAt ?? "").toLocaleDateString()}
          <Show when={secret.origin}>{(origin) => <> for <span class="font-mono">{origin()}</span></>}</Show>
          <Show when={boundLabel}>{(label) => <>. Saving another server in {label()} removes it.</>}</Show>
        </>
      );
    }
    return secret.canSet ? "Not set." : <>Save {boundLabel ?? "the server"} first.</>;
  };
  return <>{secret.description}{secret.description ? " " : ""}{detail()}</>;
}

/**
 * A write-only credential: its label and description, then Set, or Replace
 * and Remove. It is saved on its own rather than with any surrounding form,
 * since the API never returns the value to stage. Place it in a two-column
 * grid such as ConfigurationRow.
 */
export function SecretField(props: {
  id: string;
  label: string;
  description: JSX.Element;
  source: "environment" | "store" | null;
  canSet: boolean;
  disabled: boolean;
  /** Blocks setting and replacing, but not removing. */
  setBlocked?: boolean;
  /** Saves the value, or removes the secret for null. */
  onSave: (value: string | null) => Promise<void>;
}) {
  const [editing, setEditing] = createSignal(false);
  const [value, setValue] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const blocked = () => props.disabled || pending() || props.setBlocked === true;

  function close() {
    setEditing(false);
    setValue("");
    setError(null);
  }

  async function submit(next: string | null) {
    setError(null);
    setPending(true);
    try {
      await props.onSave(next);
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Failed to save");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <SettingRowLabel
        for={editing() ? props.id : undefined}
        label={props.label}
        description={props.description}
        showRequired={false}
        error={error()}
        errorId={`${props.id}-error`}
      />
      <div class="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-self-end">
        <Switch>
          <Match when={editing()}>
            <input
              id={props.id}
              type="password"
              autocomplete="off"
              class="w-full rounded-sm border border-border bg-background px-2 py-1.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50 sm:w-64"
              value={value()}
              disabled={pending()}
              aria-invalid={error() !== null || undefined}
              aria-describedby={error() === null ? undefined : `${props.id}-error`}
              ref={(element) => queueMicrotask(() => element.focus())}
              onInput={(event) => setValue(event.currentTarget.value)}
              onKeyDown={(event) => {
                // Enter saves this secret, not a surrounding form.
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (value().trim() !== "" && !blocked()) void submit(value());
                } else if (event.key === "Escape") {
                  close();
                }
              }}
            />
            <button
              type="button"
              class="rounded-sm bg-primary px-2.5 py-1 text-sm font-medium text-primary-foreground transition-colors enabled:hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              disabled={value().trim() === "" || blocked()}
              onClick={() => void submit(value())}
            >
              Save {props.label.toLowerCase()}
            </button>
            <button type="button" class={secondaryButtonClass} disabled={pending()} onClick={close}>
              Cancel
            </button>
          </Match>
          <Match when={props.source === "environment"}>
            <span class="text-sm text-muted-foreground">Set</span>
          </Match>
          <Match when={props.source === "store"}>
            <span aria-hidden="true" class="font-mono text-sm tracking-widest text-muted-foreground">••••••••</span>
            <button type="button" class={secondaryButtonClass} disabled={blocked()} onClick={() => setEditing(true)}>
              Replace
            </button>
            <button type="button" class={secondaryButtonClass} disabled={props.disabled || pending()} onClick={() => void submit(null)}>
              Remove
            </button>
          </Match>
          <Match when={props.source === null}>
            <button
              type="button"
              class={secondaryButtonClass}
              disabled={blocked() || !props.canSet}
              onClick={() => setEditing(true)}
            >
              Set {props.label.toLowerCase()}
            </button>
          </Match>
        </Switch>
      </div>
    </>
  );
}

/**
 * A source's credential row, sent with the origin of the saved URL it is for,
 * so the server refuses it if that has changed.
 */
function SecretRow(props: {
  source: SyncSourceInfo;
  secret: SyncSourceSecretInfo;
  disabled: boolean;
  /** The URL setting it is bound to has an unsaved edit in the form. */
  boundEdited: boolean;
}) {
  const save = useSyncSourceSecretSaver();
  const boundLabel = () => props.source.settingsSchema.find((field) => field.key === props.secret.boundTo)?.label;

  return (
    <ConfigurationRow changed={false} source={props.source.name}>
      <SecretField
        id={`sync-secret-${props.secret.name}`}
        label={props.secret.label}
        description={secretDescription(props.secret, boundLabel(), props.boundEdited)}
        source={props.secret.source}
        canSet={props.secret.canSet}
        disabled={props.disabled}
        setBlocked={props.boundEdited}
        onSave={(value) => save(props.secret.name, value, boundOrigin(props.source, props.secret))}
      />
    </ConfigurationRow>
  );
}

export default function SyncSourceConfigurationForm(props: SyncSourceConfigurationFormProps) {
  const updateMutation = useUpdateSyncSourceConfiguration();
  const [submitError, setSubmitError] = createSignal<string | null>(null);
  const [serverFieldErrors, setServerFieldErrors] = createSignal<Partial<Record<ConfigurationFieldPath, string>>>({});
  const [activeSubmission, setActiveSubmission] = createSignal<ActiveSubmission | null>(null);
  const [baseline, setBaseline] = createSignal({
    source: props.source,
    fingerprint: sourceFingerprint(props.source),
    values: draftFromSource(props.source),
  });
  const source = () => baseline().source;
  const [sourceEpoch, setSourceEpoch] = createSignal(0);
  let nextSubmissionId = 0;
  const validFieldPaths = () => new Set<ConfigurationFieldPath>([
    "enabled",
    "interval",
    ...source().settingsSchema.map((field) => settingsFieldPath(field.key)),
    ...discordServerSettings(source()).map((server) => serverFieldPath(server.id)),
  ]);

  const form = createForm(() => ({
    defaultValues: baseline().values,
    onSubmit: async ({ value }) => {
      const submittedSource = source();
      const epoch = sourceEpoch();
      setSubmitError(null);
      const patch = buildConfigurationPatch(submittedSource, value);
      if (Object.keys(patch).length === 0) {
        reseed(submittedSource);
        return;
      }

      try {
        const updated = await updateMutation.mutateAsync({ source: submittedSource.name, patch });
        if (epoch !== sourceEpoch()) return;
        reseed(updated);
      } catch (error) {
        if (epoch !== sourceEpoch()) return;
        // A server's error belongs on its row, including errors for individual controls.
        const field = error instanceof SyncSourceConfigurationError
          ? error.field?.replace(/^(settings\.guilds\.[^.]+)\.(sync|timeline)$/, "$1")
          : undefined;
        if (field && validFieldPaths().has(field as ConfigurationFieldPath)) {
          setFieldError(field as ConfigurationFieldPath, (error as Error).message);
        } else {
          setSubmitError(error instanceof Error ? error.message : "Failed to save configuration");
        }
      }
    },
  }));
  const isDefaultValue = form.useSelector((state) => state.isDefaultValue);
  const isSubmitting = form.useSelector((state) => state.isSubmitting);
  // Each server changed counts as a change, though all of them are one field.
  const dirtyCount = form.useSelector((state) =>
    Object.entries(state.fieldMeta).filter(([name, meta]) => name !== "servers" && meta && !meta.isDefaultValue).length +
    discordServerSettings(source()).filter((server) => serverChanged(state.values.servers[server.id], server)).length
  );
  const normalServersShowingAll = form.useSelector((state) =>
    Object.entries(state.values.servers).filter(([, server]) => server.sync === "normal" && server.timeline === "all")
  );
  // Names the app already knows from synced messages, else the name in the
  // settings. Rows render from the settings while the names load.
  const knownServers = useDiscordServers(() => discordServerSettings(source()).length > 0);
  const servers = createMemo(() => {
    const names = new Map(
      (knownServers.isSuccess ? knownServers.data.servers : [])
        .filter((server) => server.name !== UNKNOWN_SERVER_NAME)
        .map((server) => [server.guildId, server.name]),
    );
    return new Map(
      discordServerSettings(source())
        .map((server) => ({ ...server, label: names.get(server.id) ?? server.name ?? server.id }))
        .sort((a, b) => a.label.localeCompare(b.label))
        .map((server) => [server.id, server]),
    );
  });
  // Rows keyed by id, so a name arriving later doesn't replace a focused control.
  const serverIds = createMemo(() => [...servers().keys()], undefined, {
    equals: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]),
  });
  const fieldMeta = form.useSelector((state) => state.fieldMeta);
  const boundFieldEdited = (path: ConfigurationFieldPath) => fieldMeta()[path]?.isDefaultValue === false;
  const canUseSourceDefaults = form.useSelector((state) =>
    state.values.interval !== "" ||
    source().settingsSchema.some(
      (field) => hasSettingDefault(field) && state.values.settings[field.key] !== null
    )
  );
  const isCurrentSubmissionPending = () => activeSubmission()?.sourceEpoch === sourceEpoch();
  const isCurrentBusy = () => isSubmitting() || isCurrentSubmissionPending();

  function reseed(source: SyncSourceInfo) {
    const values = draftFromSource(source);
    setBaseline({
      source,
      fingerprint: sourceFingerprint(source),
      values,
    });
    setSubmitError(null);
    setServerFieldErrors({});
    form.reset(values);
  }

  function setFieldError(path: ConfigurationFieldPath, message: string | undefined) {
    setServerFieldErrors((previous) => {
      const next = { ...previous };
      if (message === undefined) delete next[path];
      else next[path] = message;
      return next;
    });
  }

  function clearServerError(path: ConfigurationFieldPath) {
    setSubmitError(null);
    if (serverFieldErrors()[path] !== undefined) setFieldError(path, undefined);
  }

  function stageSourceDefaults() {
    form.setFieldValue("interval", "");
    clearServerError("interval");
    for (const field of source().settingsSchema) {
      if (!hasSettingDefault(field)) continue;
      const path = settingsFieldPath(field.key);
      form.setFieldValue(path, null);
      clearServerError(path);
    }
  }

  createEffect(on(
    () => [props.source.name, sourceFingerprint(props.source), isDefaultValue(), isSubmitting()] as const,
    ([sourceName, fingerprint, defaultValue, submitting]) => {
      if (sourceName !== baseline().source.name) {
        setSourceEpoch((epoch) => epoch + 1);
        reseed(props.source);
        return;
      }
      if (fingerprint !== baseline().fingerprint && defaultValue && !submitting) {
        reseed(props.source);
      }
    }
  ));

  useBeforeLeave((event) => {
    if (isDefaultValue() || event.defaultPrevented) return;
    event.preventDefault();
    if (window.confirm("Discard unsaved configuration changes?")) {
      event.retry(true);
    }
  });

  createEffect(() => {
    if (isDefaultValue()) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    onCleanup(() => window.removeEventListener("beforeunload", handleBeforeUnload));
  });

  return (
    <form
      aria-label="Source configuration"
      class="overflow-clip rounded-lg border border-border bg-card"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (activeSubmission() !== null) return;
        const submission: ActiveSubmission = {
          id: ++nextSubmissionId,
          sourceEpoch: sourceEpoch(),
        };
        setActiveSubmission(submission);
        void form.handleSubmit()
          .finally(() => {
            setActiveSubmission((current) => current?.id === submission.id ? null : current);
          })
          .catch(() => {});
      }}
    >
      <div class="flex min-h-11 items-center gap-3 border-b border-border px-4 py-2.5">
        <div class="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Configuration
        </div>
        <span class="h-px flex-1 bg-border" />
        <Show when={dirtyCount() > 0}>
          <span role="status" class="text-xs text-muted-foreground">
            <span class="font-mono text-foreground">{dirtyCount()}</span> unsaved {dirtyCount() === 1 ? "change" : "changes"}
          </span>
        </Show>
      </div>

      <div class="divide-y divide-border">
        <form.Field name="enabled">
          {(field) => (
            <ConfigurationRow changed={!field().state.meta.isDefaultValue} source={source().name}>
              <SettingRowLabel
                label="Automatic sync"
                description={field().state.value
                  ? "Runs on the schedule below."
                  : "Paused — no syncs will run until re-enabled."}
                showRequired={false}
                error={serverFieldErrors().enabled ?? null}
                errorId="sync-error-enabled"
              />
              <div class="sm:justify-self-end">
                <StagedToggle
                  label="Automatic sync"
                  checked={field().state.value}
                  disabled={isCurrentBusy()}
                  invalid={serverFieldErrors().enabled !== undefined}
                  describedBy={serverFieldErrors().enabled === undefined ? undefined : "sync-error-enabled"}
                  onChange={(value) => {
                    field().handleChange(value);
                    clearServerError("enabled");
                  }}
                />
              </div>
            </ConfigurationRow>
          )}
        </form.Field>

        <form.Field name="interval">
          {(field) => (
            <ConfigurationRow changed={!field().state.meta.isDefaultValue} source={source().name}>
              <SettingRowLabel
                for="sync-interval-input"
                label="Sync interval"
                description={field().state.value.trim() === ""
                  ? <>Using the default, <span class="font-mono">{source().defaultInterval}</span></>
                  : <>Custom · default is <span class="font-mono">{source().defaultInterval}</span></>}
                showRequired={false}
                error={serverFieldErrors().interval ?? null}
                errorId="sync-error-interval"
              />
              <div class="flex flex-wrap items-center gap-2 sm:justify-self-end">
                <input
                  id="sync-interval-input"
                  name={field().name}
                  class="w-full rounded-sm border border-border bg-background px-2 py-1.5 font-mono text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50 sm:w-32"
                  value={field().state.value}
                  placeholder={source().defaultInterval}
                  disabled={isCurrentBusy()}
                  aria-invalid={serverFieldErrors().interval !== undefined || undefined}
                  aria-describedby={serverFieldErrors().interval === undefined ? undefined : "sync-error-interval"}
                  onBlur={field().handleBlur}
                  onInput={(event) => {
                    field().handleChange(event.currentTarget.value);
                    clearServerError("interval");
                  }}
                />
                <Show when={source().interval !== null && field().state.value !== ""}>
                  <RemoveOverrideButton
                    label="Use default"
                    fieldLabel="Sync interval"
                    disabled={isCurrentBusy()}
                    onClick={() => {
                      field().handleChange("");
                      clearServerError("interval");
                    }}
                  />
                </Show>
              </div>
            </ConfigurationRow>
          )}
        </form.Field>

        <For each={source().settingsSchema}>
          {(configField) => {
            const path = settingsFieldPath(configField.key);
            return (
              <form.Field
                name={path}
                validators={configField.type === "number"
                  ? { onChange: ({ value }) => numberSettingError(configField, value) }
                  : undefined}
              >
                {(field) => (
                  <Switch>
                    <Match when={configField.type === "boolean" ? configField : undefined}>
                      {(booleanField) => {
                        const checked = () => effectiveDraftValue(
                          booleanField(),
                          field().state.value
                        ) === true;
                        return (
                          <ConfigurationRow changed={!field().state.meta.isDefaultValue} source={source().name}>
                            <SettingRowLabel
                              label={booleanField().label}
                              description={settingDescription(
                                booleanField(),
                                field().state.value
                              )}
                              showRequired={false}
                              error={serverFieldErrors()[path] ?? null}
                              errorId={`sync-error-${booleanField().key}`}
                            />
                            <div class="flex flex-wrap items-center gap-2 sm:justify-self-end">
                              <StagedToggle
                                label={booleanField().label}
                                checked={checked()}
                                disabled={isCurrentBusy()}
                                invalid={serverFieldErrors()[path] !== undefined}
                                describedBy={serverFieldErrors()[path] === undefined
                                  ? undefined
                                  : `sync-error-${booleanField().key}`}
                                onChange={(value) => {
                                  field().handleChange(value);
                                  clearServerError(path);
                                }}
                              />
                              <Show when={field().state.value !== null && canRemoveSettingOverride(booleanField())}>
                                <RemoveOverrideButton
                                  label={settingDefaultActionLabel(booleanField())}
                                  fieldLabel={booleanField().label}
                                  disabled={isCurrentBusy()}
                                  onClick={() => {
                                    field().handleChange(null);
                                    clearServerError(path);
                                  }}
                                />
                              </Show>
                            </div>
                          </ConfigurationRow>
                        );
                      }}
                    </Match>
                    <Match when={configField.type === "select" ? configField : undefined}>
                      {(selectField) => {
                        const value = () => stringDraft(selectField(), field().state.value);
                        return (
                          <ConfigurationRow changed={!field().state.meta.isDefaultValue} source={source().name}>
                            <SettingRowLabel
                              label={selectField().label}
                              description={settingDescription(
                                selectField(),
                                field().state.value
                              )}
                              showRequired={selectField().required === true && !hasDraftValue(selectField(), value())}
                              error={serverFieldErrors()[path] ?? null}
                              errorId={`sync-error-${selectField().key}`}
                            />
                            <div class="flex max-w-full flex-wrap items-center gap-2 overflow-x-auto sm:justify-self-end">
                              <SegmentedControl
                                options={selectSegments(selectField().options, value())}
                                value={value()}
                                disabled={isCurrentBusy()}
                                label={selectField().label}
                                invalid={serverFieldErrors()[path] !== undefined}
                                describedBy={serverFieldErrors()[path] === undefined
                                  ? undefined
                                  : `sync-error-${selectField().key}`}
                                onChange={(nextValue) => {
                                  field().handleChange(nextValue);
                                  clearServerError(path);
                                }}
                              />
                              <Show when={field().state.value !== null && canRemoveSettingOverride(selectField())}>
                                <RemoveOverrideButton
                                  label={settingDefaultActionLabel(selectField())}
                                  fieldLabel={selectField().label}
                                  disabled={isCurrentBusy()}
                                  onClick={() => {
                                    field().handleChange(null);
                                    clearServerError(path);
                                  }}
                                />
                              </Show>
                            </div>
                          </ConfigurationRow>
                        );
                      }}
                    </Match>
                    <Match when={configField.type === "string-list" ? configField : undefined}>
                      {(listField) => {
                        const value = () => stringDraft(listField(), field().state.value);
                        return (
                          <ConfigurationRow
                            changed={!field().state.meta.isDefaultValue}
                            source={source().name}
                            align="start"
                          >
                            <SettingRowLabel
                              for={`sync-setting-${listField().key}`}
                              label={listField().label}
                              description={settingDescription(
                                listField(),
                                field().state.value
                              )}
                              showRequired={listField().required === true && !hasDraftValue(listField(), value())}
                              error={serverFieldErrors()[path] ?? null}
                              errorId={`sync-error-${listField().key}`}
                            />
                            <div class="flex w-full flex-wrap items-start gap-2 sm:w-auto sm:justify-self-end">
                              <textarea
                                id={`sync-setting-${listField().key}`}
                                name={field().name}
                                class={`h-24 w-full rounded-sm border border-border bg-background px-2 py-1.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50 sm:w-64 ${field().state.value === null || isInvalidStoredOverride(field().state.value) ? "text-muted-foreground" : "text-foreground"}`}
                                value={value()}
                                placeholder={listField().placeholder ?? "One per line"}
                                disabled={isCurrentBusy()}
                                aria-invalid={serverFieldErrors()[path] !== undefined || undefined}
                                aria-describedby={serverFieldErrors()[path] === undefined
                                  ? undefined
                                  : `sync-error-${listField().key}`}
                                onBlur={field().handleBlur}
                                onInput={(event) => {
                                  field().handleChange(event.currentTarget.value);
                                  clearServerError(path);
                                }}
                              />
                              <Show when={field().state.value !== null && canRemoveSettingOverride(listField())}>
                                <RemoveOverrideButton
                                  label={settingDefaultActionLabel(listField())}
                                  fieldLabel={listField().label}
                                  disabled={isCurrentBusy()}
                                  onClick={() => {
                                    field().handleChange(null);
                                    clearServerError(path);
                                  }}
                                />
                              </Show>
                            </div>
                          </ConfigurationRow>
                        );
                      }}
                    </Match>
                    <Match when={configField.type === "string" || configField.type === "number"}>
                      {(() => {
                        const value = () => stringDraft(configField, field().state.value);
                        const error = () => serverFieldErrors()[path] ?? changeError(field().state.meta.errorMap.onChange);
                        return (
                          <ConfigurationRow changed={!field().state.meta.isDefaultValue} source={source().name}>
                            <SettingRowLabel
                              for={`sync-setting-${configField.key}`}
                              label={configField.label}
                              description={settingDescription(
                                configField,
                                field().state.value
                              )}
                              showRequired={configField.required === true && !hasDraftValue(configField, value())}
                              error={error()}
                              errorId={`sync-error-${configField.key}`}
                            />
                            <div class="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-self-end">
                              <input
                                id={`sync-setting-${configField.key}`}
                                name={field().name}
                                inputmode={configField.type === "number"
                                  ? (configField.integer ? "numeric" : "decimal")
                                  : undefined}
                                class={`${configField.type === "number" ? "font-mono sm:w-32" : "sm:w-64"} w-full rounded-sm border border-border bg-background px-2 py-1.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50 ${field().state.value === null || isInvalidStoredOverride(field().state.value) ? "text-muted-foreground" : "text-foreground"}`}
                                value={value()}
                                placeholder={configField.placeholder ?? ""}
                                disabled={isCurrentBusy()}
                                aria-invalid={error() !== null || undefined}
                                aria-describedby={error() === null ? undefined : `sync-error-${configField.key}`}
                                onBlur={field().handleBlur}
                                onInput={(event) => {
                                  field().handleChange(event.currentTarget.value);
                                  clearServerError(path);
                                }}
                              />
                              <Show when={field().state.value !== null && canRemoveSettingOverride(configField)}>
                                <RemoveOverrideButton
                                  label={settingDefaultActionLabel(configField)}
                                  fieldLabel={configField.label}
                                  disabled={isCurrentBusy()}
                                  onClick={() => {
                                    field().handleChange(null);
                                    clearServerError(path);
                                  }}
                                />
                              </Show>
                            </div>
                          </ConfigurationRow>
                        );
                      })()}
                    </Match>
                  </Switch>
                )}
              </form.Field>
            );
          }}
        </For>

        {/* From the live source, not the draft's baseline: secrets aren't staged, and saving one changes only them. */}
        <For each={props.source.secrets}>
          {(secret) => (
            <SecretRow
              source={props.source}
              secret={secret}
              disabled={isCurrentBusy()}
              boundEdited={secret.boundTo !== undefined && boundFieldEdited(settingsFieldPath(secret.boundTo))}
            />
          )}
        </For>

        <Show when={serverIds().length > 0}>
          <form.Field name="servers">
            {(field) => (
              <>
                <div class="px-4 py-3">
                  <div class="text-sm font-medium">Servers</div>
                  <div class="mt-0.5 text-xs text-muted-foreground">
                    Normal servers sync on the schedule above. Frequent ones are also checked every couple of minutes
                    by <A class="underline underline-offset-2 hover:text-foreground" href="/sync/discord-servers?tab=settings">Discord Servers</A>,
                    once its automatic sync is on. Off stops syncing a server and keeps what it has.
                  </div>
                  <p class="mt-2 text-xs text-muted-foreground">
                    “When I post” keeps the whole exchange on your day timeline when you send a message.
                    All synced messages stay searchable.
                  </p>
                  <button
                    type="button"
                    class={`${secondaryButtonClass} mt-2`}
                    disabled={isCurrentBusy() || !normalServersShowingAll().length}
                    onClick={() => {
                      const next = { ...field().state.value };
                      for (const [id, server] of normalServersShowingAll()) {
                        next[id] = { ...server, timeline: "participating" };
                        clearServerError(serverFieldPath(id));
                      }
                      field().handleChange(next);
                    }}
                  >
                    Set Normal servers to “When I post”
                  </button>
                </div>
                <For each={serverIds()}>
                  {(id) => {
                    const server = () => servers().get(id);
                    const path = serverFieldPath(id);
                    const draft = () => field().state.value[id];
                    const change = (patch: Partial<DiscordServerPreferences>) => {
                      field().handleChange({ ...field().state.value, [id]: { ...draft(), ...patch } });
                      clearServerError(path);
                    };
                    return (
                      <Show when={server()}>
                        {(server) => (
                          <ConfigurationRow changed={serverChanged(draft(), server())} source={source().name}>
                            <SettingRowLabel
                              label={server().label}
                              description={server().sparse ? "Synced sparsely, so it can't be checked frequently" : undefined}
                              showRequired={false}
                              error={serverFieldErrors()[path] ?? null}
                              errorId={`sync-error-server-${id}`}
                            />
                            <div class="flex flex-wrap items-center gap-3 sm:justify-end">
                              <SegmentedControl
                                options={GUILD_SYNC_MODES
                                  .filter((mode) => !(server().sparse && mode === "frequent"))
                                  .map((mode) => ({ value: mode, label: SERVER_SYNC_LABELS[mode] }))}
                                value={draft()?.sync ?? server().sync}
                                disabled={isCurrentBusy()}
                                label={`Sync for ${server().label}`}
                                invalid={serverFieldErrors()[path] !== undefined}
                                describedBy={serverFieldErrors()[path] === undefined ? undefined : `sync-error-server-${id}`}
                                onChange={(sync) => change({ sync })}
                              />
                              <label class="flex items-center gap-2 text-xs text-muted-foreground">
                                Day timeline
                                <select
                                  aria-label={`Day timeline for ${server().label}`}
                                  class="min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                                  value={draft()?.timeline ?? server().timeline}
                                  disabled={isCurrentBusy()}
                                  aria-invalid={serverFieldErrors()[path] !== undefined || undefined}
                                  aria-describedby={serverFieldErrors()[path] === undefined ? undefined : `sync-error-server-${id}`}
                                  onChange={(event) => {
                                    const timeline = event.currentTarget.value;
                                    if (isGuildTimelineMode(timeline)) change({ timeline });
                                  }}
                                >
                                  <For each={GUILD_TIMELINE_MODES}>
                                    {(mode) => <option value={mode}>{SERVER_TIMELINE_LABELS[mode]}</option>}
                                  </For>
                                </select>
                              </label>
                            </div>
                          </ConfigurationRow>
                        )}
                      </Show>
                    );
                  }}
                </For>
              </>
            )}
          </form.Field>
        </Show>
      </div>

      <div class="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-card/95 px-2 py-3 backdrop-blur-sm sm:px-4">
        <div class="mr-auto flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1 sm:flex-1">
          <button
            type="button"
            class="rounded-sm px-2 py-1.5 text-sm text-primary/90 transition-colors enabled:hover:bg-primary/10 enabled:hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:text-muted-foreground disabled:opacity-50"
            disabled={!canUseSourceDefaults() || isCurrentBusy()}
            onClick={stageSourceDefaults}
          >
            Use source defaults
          </button>
          <Show when={submitError()}>
            {(message) => <div role="alert" class="wrap-anywhere text-xs text-destructive">{message()}</div>}
          </Show>
        </div>
        <button
          type="reset"
          class="rounded-sm px-3 py-1.5 text-sm text-muted-foreground transition-colors enabled:hover:bg-accent enabled:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          disabled={isDefaultValue() || isCurrentBusy()}
          onClick={(event) => {
            event.preventDefault();
            reseed(props.source);
          }}
        >
          Discard changes
        </button>
        <button
          type="submit"
          class="rounded-sm bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground transition-colors enabled:hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          disabled={isDefaultValue() || activeSubmission() !== null}
        >
          <Show when={!isCurrentSubmissionPending()} fallback={<span class="animate-pulse">Saving changes...</span>}>
            Save changes
          </Show>
        </button>
      </div>
    </form>
  );
}
