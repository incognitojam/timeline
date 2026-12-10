import { useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, createUniqueId, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import { createMcpToken, type McpToken } from "../lib/api";
import { formatRelativeTime } from "../lib/format";
import { formatAbsoluteTime, timestampToBrowserIso } from "../lib/mcp-format";
import { queryKeys, useMcpTokens, useRevokeMcpToken } from "../lib/queries";
import Dialog from "../ui/Dialog";
import { IconAdd, IconWarning } from "../ui/icons";
import { CopyValue, type FreshToken } from "./McpConnectGuide";

export const BUTTON = "rounded-sm border border-border px-3 py-1.5 text-sm text-foreground transition-colors enabled:hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const PRIMARY_BUTTON = "rounded-sm bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground transition-colors enabled:hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
export const DESTRUCTIVE_BUTTON = "rounded-sm bg-destructive px-3.5 py-1.5 text-sm font-medium text-destructive-foreground transition-colors enabled:hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
const BADGE = "inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground";

export function When(props: { at: string }) {
  return <span title={formatAbsoluteTime(props.at)}>{formatRelativeTime(timestampToBrowserIso(props.at))}</span>;
}

const LABEL_MISSING = "Enter a label.";

function CreateForm(props: { onCreated: (created: FreshToken) => void; onCancel: () => void }) {
  const queryClient = useQueryClient();
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [label, setLabel] = createSignal("");
  const [readOnly, setReadOnly] = createSignal(false);
  const [tailnetOnly, setTailnetOnly] = createSignal(false);
  let input: HTMLInputElement | undefined;
  onMount(() => input?.focus());
  // A create that finishes after this form was cancelled, or after the page was left, is not shown:
  // its token is in the list to revoke.
  let open = true;
  const close = () => { open = false; };
  window.addEventListener("pagehide", close);
  onCleanup(() => {
    close();
    window.removeEventListener("pagehide", close);
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    // Not disabled while pending: a disabled button would drop keyboard focus.
    if (pending()) return;
    const name = label().trim();
    if (!name) {
      setError(LABEL_MISSING);
      input?.focus();
      return;
    }
    setPending(true);
    setError(null);
    try {
      const options = { readOnly: readOnly(), tailnetOnly: tailnetOnly() };
      const { id, token } = await createMcpToken({ label: name, read_only: options.readOnly, tailnet_only: options.tailnetOnly });
      if (open) props.onCreated({ id, label: name, token, ...options });
      void queryClient.invalidateQueries({ queryKey: queryKeys.mcpTokens() });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setPending(false);
    }
  }

  return (
    <form noValidate aria-label="Create a token" class="rounded-lg border border-border p-4" onSubmit={(event) => void submit(event)}>
      <label class="block text-sm font-medium" for="mcp-token-label">Label</label>
      <input
        id="mcp-token-label"
        ref={input}
        class="mt-1 w-full rounded-sm border border-border bg-background px-2 py-1.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        value={label()}
        onInput={(event) => {
          setLabel(event.currentTarget.value);
          if (error() === LABEL_MISSING) setError(null);
        }}
        placeholder="e.g. claude-ai"
        aria-describedby={error() ? "mcp-token-label-hint mcp-token-error" : "mcp-token-label-hint"}
        aria-invalid={error() === LABEL_MISSING || undefined}
        required
      />
      <p id="mcp-token-label-hint" class="mt-1 text-xs text-muted-foreground">Names the token in the list, such as the client that will use it.</p>

      <fieldset class="mt-4 space-y-3">
        <legend class="sr-only">Options</legend>
        <div class="flex items-start gap-2 text-sm">
          <input id="mcp-token-read-only" type="checkbox" class="mt-1" checked={readOnly()} onChange={(event) => setReadOnly(event.currentTarget.checked)} aria-describedby="mcp-token-read-only-hint" />
          <div>
            <label for="mcp-token-read-only">Read-only</label>
            <p id="mcp-token-read-only-hint" class="text-xs text-muted-foreground">Not offered the tools that save or delete memory notes. Tick it for claude.ai unless it should save notes.</p>
          </div>
        </div>
        <div class="flex items-start gap-2 text-sm">
          <input id="mcp-token-tailnet-only" type="checkbox" class="mt-1" checked={tailnetOnly()} onChange={(event) => setTailnetOnly(event.currentTarget.checked)} aria-describedby="mcp-token-tailnet-hint" />
          <div>
            <label for="mcp-token-tailnet-only">Tailnet only</label>
            <p id="mcp-token-tailnet-hint" class="text-xs text-muted-foreground">Refused over public access, so claude.ai cannot use it. Tick it for a client on your tailnet or on the Mac running Timeline.</p>
          </div>
        </div>
      </fieldset>

      <Show when={error()}>
        {(message) => <p id="mcp-token-error" role="alert" class="mt-4 text-xs text-destructive">{message()}</p>}
      </Show>
      <div class="mt-5 flex justify-end gap-2">
        <button type="button" class={BUTTON} onClick={() => props.onCancel()}>Cancel</button>
        <button type="submit" class={PRIMARY_BUTTON} aria-disabled={pending()}>{pending() ? "Creating…" : "Create token"}</button>
      </div>
    </form>
  );
}

/** The text of a token created on this visit, under its row until the page is left. */
function TokenText(props: {
  token: FreshToken;
  revealed: boolean;
  focus: boolean;
  onToggleShow: () => void;
}) {
  let copyButton: HTMLButtonElement | undefined;
  const warningId = createUniqueId();
  // Just created: the form that had focus is gone; start on the one thing to do now.
  onMount(() => props.focus && copyButton?.focus());
  return (
    <div class="mt-2 w-full rounded-md bg-primary/5 px-3 py-2" data-testid="new-mcp-token">
      <p id={warningId} class="flex items-start gap-1.5 text-sm text-foreground">
        <IconWarning class="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden />
        <span><span class="sr-only">Token created. </span>Copy it now. It can't be shown again after you leave this page.</span>
      </p>
      <CopyValue
        value={props.token.token}
        secret={props.token.token}
        revealed={props.revealed}
        name="token"
        testId="new-mcp-token-value"
        describedBy={warningId}
        ref={(button) => { copyButton = button; }}
      >
        <button type="button" class={BUTTON} aria-label={`${props.revealed ? "Hide" : "Show"} token`} onClick={() => props.onToggleShow()}>
          {props.revealed ? "Hide" : "Show"}
        </button>
      </CopyValue>
    </div>
  );
}

function TokenRow(props: { token: McpToken; onRevoke: () => void; children?: JSX.Element }) {
  return (
    <li class={`flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3 ${props.token.revoked_at ? "opacity-60" : ""}`}>
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="font-medium [overflow-wrap:anywhere]">{props.token.label}</span>
          <span class={BADGE}>{props.token.read_only ? "read-only" : "full access"}</span>
          <Show when={props.token.tailnet_only}><span class={BADGE}>tailnet only</span></Show>
          <Show when={props.token.revoked_at}>{(at) => <span class={BADGE}>revoked <When at={at()} /></span>}</Show>
        </div>
        <div class="mt-1 text-xs text-muted-foreground">
          Created <When at={props.token.created_at} /> ·{" "}
          <Show when={props.token.last_used_at} fallback="never used">
            {(at) => <>last used <When at={at()} /></>}
          </Show>
          <Show when={props.token.last_client}>{(client) => <> by <span class="[overflow-wrap:anywhere]">{client()}</span></>}</Show>
        </div>
      </div>
      <Show when={!props.token.revoked_at}>
        <button type="button" class={BUTTON} onClick={() => props.onRevoke()}>Revoke</button>
      </Show>
      {props.children}
    </li>
  );
}

// One column a phone wide; the minmax keeps a long line from widening it.
export const SECTION = "grid grid-cols-[minmax(0,1fr)] gap-4 border-t border-border pt-6 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] md:gap-8";

/** A token just created, as a row, if the list could not be fetched. */
function asRow(token: FreshToken): McpToken {
  return {
    id: token.id, label: token.label, read_only: token.readOnly, tailnet_only: token.tailnetOnly,
    created_at: new Date().toISOString().slice(0, 19).replace("T", " "),
    last_used_at: null, last_client: null, revoked_at: null,
  };
}

/**
 * The Tokens section: create inline, list and revoke. The page holds the
 * tokens created on this visit (`created`), whose text their rows show.
 */
export default function McpTokensPanel(props: {
  created: readonly FreshToken[];
  isShown: (id: number) => boolean;
  onCreated: (fresh: FreshToken) => void;
  onToggleShow: (id: number) => void;
  onRevoked: (id: number) => void;
}) {
  const query = useMcpTokens();
  const revoke = useRevokeMcpToken();
  const [creating, setCreating] = createSignal(false);
  const [revoking, setRevoking] = createSignal<McpToken | null>(null);
  let createButton: HTMLButtonElement | undefined;
  // The token whose Copy takes focus when its text first appears.
  let focusId: number | null = null;
  const created = (fresh: FreshToken) => {
    focusId = fresh.id;
    setCreating(false);
    props.onCreated(fresh);
  };
  // Cancel removes the control that had focus; hand it to Create token.
  const cancel = () => {
    setCreating(false);
    createButton?.focus();
  };
  // A token revoked elsewhere, in another tab or with the CLI, loses its text here too.
  createEffect(() => {
    for (const token of query.data?.tokens ?? []) {
      if (token.revoked_at && props.created.some((fresh) => fresh.id === token.id)) props.onRevoked(token.id);
    }
  });
  // Newest first; one just created is listed even before, or without, the list having it.
  const rows = () => {
    const listed = query.data?.tokens ?? [];
    const known = new Set(listed.map((token) => token.id));
    return [...props.created.filter((token) => !known.has(token.id)).map(asRow), ...listed];
  };
  const text = (id: number) => props.created.find((token) => token.id === id);
  const row = (id: number) => rows().find((token) => token.id === id);

  function askRevoke(token: McpToken) {
    revoke.reset();
    setRevoking(token);
  }

  async function confirmRevoke(token: McpToken) {
    await revoke.mutateAsync(token.id);
    props.onRevoked(token.id);
    if (revoking()?.id === token.id) setRevoking(null);
  }

  return (
    <section aria-labelledby="agent-tokens-heading" class={SECTION}>
      <div class="min-w-0">
        <h2 id="agent-tokens-heading" class="text-sm font-medium text-foreground">Tokens</h2>
        <p class="mt-1 text-xs text-muted-foreground">
          A token is shown once, when you create it. Revoking one stops its client on the next request.
        </p>
        <Show when={!creating()}>
          <button type="button" ref={createButton} class={`${PRIMARY_BUTTON} mt-3 inline-flex items-center gap-1.5`} onClick={() => setCreating(true)}>
            <IconAdd class="h-4 w-4" />
            Create token
          </button>
        </Show>
      </div>

      <div class="min-w-0 space-y-4">
        <Show when={creating()}>
          <CreateForm onCreated={created} onCancel={cancel} />
        </Show>

        <Show when={query.isError}>
          <div class="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">Failed to load MCP tokens.</div>
        </Show>

        <Show
          when={rows().length > 0}
          fallback={<Show when={query.data}><div class="rounded-lg bg-card p-4 text-sm text-muted-foreground">No tokens created here yet.</div></Show>}
        >
          <ul class="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {/* By id, so a row stays mounted, with its focus, when the list replaces its data. */}
            <For each={rows().map((token) => token.id)}>
              {(id) => (
                <Show when={row(id)}>
                  {(token) => (
                    <TokenRow token={token()} onRevoke={() => askRevoke(token())}>
                      <Show when={text(id)} keyed>
                        {(fresh) => {
                          const focus = focusId === fresh.id;
                          if (focus) focusId = null;
                          return (
                            <TokenText
                              token={fresh}
                              revealed={props.isShown(fresh.id)}
                              focus={focus}
                              onToggleShow={() => props.onToggleShow(fresh.id)}
                            />
                          );
                        }}
                      </Show>
                    </TokenRow>
                  )}
                </Show>
              )}
            </For>
          </ul>
        </Show>
        <Show when={query.data?.env_token_count}>
          {(count) => (
            <p class="text-xs text-muted-foreground">
              {count() === 1 ? "1 token" : `${count()} tokens`} from <code>MCP_TOKENS</code> in the env file, with full access, not listed here.
            </p>
          )}
        </Show>
      </div>

      <Dialog open={revoking() !== null} onClose={() => setRevoking(null)} title="Revoke this token?">
        <Show when={revoking()}>
          {(token) => (
            <>
              <p class="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                Clients using “{token().label}” will be refused from their next request, including sessions already open. This cannot be undone.
              </p>
              <Show when={revoke.error}>
                {(error) => <p role="alert" class="mt-3 text-xs text-destructive">{error().message}</p>}
              </Show>
              <div class="mt-5 flex justify-end gap-2">
                <button type="button" class={BUTTON} onClick={() => setRevoking(null)}>Cancel</button>
                <button type="button" class={DESTRUCTIVE_BUTTON} disabled={revoke.isPending} onClick={() => void confirmRevoke(token()).catch(() => {})}>
                  Revoke
                </button>
              </div>
            </>
          )}
        </Show>
      </Dialog>
    </section>
  );
}
