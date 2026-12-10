import { createSignal, createUniqueId, type JSX, Match, onCleanup, Show, Switch } from "solid-js";
import type { McpConnectInfo } from "../lib/api";
import { formatTime } from "../lib/format";
import { useMcpConnectInfo } from "../lib/queries";
import { IconCheck, IconCopy, IconWarning } from "../ui/icons";
import SegmentedControl, { type SegmentedControlOption } from "../ui/SegmentedControl";

const DOCS = "https://github.com/incognitojam/timeline/blob/main/docs/user";
const COPY_BUTTON = "inline-flex shrink-0 items-center gap-1.5 rounded-sm border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const LINK = "underline underline-offset-2 hover:text-foreground";
const CODE = "min-w-0 break-all rounded-sm bg-muted px-2 py-1.5 font-mono text-xs text-foreground";
// A command over several lines keeps its lines whole and scrolls sideways rather than breaking mid-word.
const CODE_BLOCK = "block w-full min-w-0 overflow-x-auto whitespace-pre rounded-sm bg-muted px-2 py-1.5 font-mono text-xs text-foreground";
const codeClass = (value: string) => (value.includes("\n") ? CODE_BLOCK : CODE);
const PLACEHOLDER_URL = "https://<node>.ts.net/mcp";

const KEYCHAIN_SAVE = "security add-generic-password -U -a timeline -s timeline-mcp -w";
// Prints the header only for a value shaped like a token (`tlm_` and base64url); a missing item, a locked
// Keychain or a mistyped value (empty, or the command pasted at the prompt) exits non-zero, printing nothing.
const HEADERS_HELPER = `t=$(security find-generic-password -a timeline -s timeline-mcp -w) && case $t in tlm_*[!A-Za-z0-9_-]*) exit 1;; tlm_?*) printf '{"Authorization":"Bearer %s"}' "$t";; *) exit 1;; esac`;

/** Adds Timeline to Claude Code with its token read from the Keychain on each connect; the quoted heredoc keeps the shell out of the JSON. */
export function claudeCodeCommand(url: string): string {
  return `claude mcp add-json -s user timeline - <<'EOF'\n${JSON.stringify({ type: "http", url, headersHelper: HEADERS_HELPER })}\nEOF`;
}

/** An https `.ts.net` origin on the default port, which is what Funnel serves; null otherwise. */
function funnelOrigin(candidate: string | null): string | null {
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" && !url.port && url.hostname.endsWith(".ts.net") ? url.origin : null;
  } catch {
    return null;
  }
}

/** The `/mcp` URL at this page's tailnet address, else at the configured public URL; null when neither is one Funnel serves. */
export function mcpServerUrl(publicUrl: string | null, here: Location = window.location): string | null {
  const origin = funnelOrigin(here.origin) ?? funnelOrigin(publicUrl);
  return origin ? `${origin}/mcp` : null;
}

/** How a secret shows until revealed: enough of the start to recognise it. Only this reaches the DOM. */
export function maskSecret(secret: string): string {
  return `${secret.slice(0, 8)}${"•".repeat(12)}`;
}

/**
 * A value with a button that copies it. `name` finishes the button's
 * accessible name ("Copy <name>"), and success or failure is announced.
 * With `secret`, that part of the value is masked unless `revealed`; the
 * copy is always the full value.
 */
export function CopyValue(props: {
  value: string;
  name: string;
  secret?: string;
  revealed?: boolean;
  testId?: string;
  describedBy?: string;
  ref?: (button: HTMLButtonElement) => void;
  children?: JSX.Element;
}) {
  const [copied, setCopied] = createSignal<boolean | null>(null);
  // "Copied" fades back to "Copy", so copying again is announced again.
  let reset: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(reset));
  const masked = () => props.secret !== undefined && !props.revealed;
  const noteId = createUniqueId();
  const shown = () => (props.secret !== undefined && masked() ? props.value.replace(props.secret, () => maskSecret(props.secret ?? "")) : props.value);
  async function copy() {
    clearTimeout(reset);
    setCopied(null);
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
      reset = setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <code data-testid={props.testId} class={codeClass(props.value)} aria-hidden={masked() || undefined}>{shown()}</code>
      <Show when={masked()}><span id={noteId} class="sr-only">{`The ${props.name} is hidden. Copy copies it in full; Show token reveals it.`}</span></Show>
      <button type="button" ref={props.ref} class={COPY_BUTTON} aria-label={`Copy ${props.name}`} aria-describedby={[props.describedBy, masked() ? noteId : undefined].filter(Boolean).join(" ") || undefined} onClick={() => void copy()}>
        <Show when={copied()} fallback={<IconCopy class="h-4 w-4" />}><IconCheck class="h-4 w-4" /></Show>
        {copied() ? "Copied" : "Copy"}
      </button>
      {props.children}
      <span role="status" class="sr-only">{copied() ? `Copied ${props.name}` : ""}</span>
      <Show when={copied() === false}>
        <p role="alert" class="w-full text-xs text-destructive">
          Could not copy.{masked() ? " Show it, then select it and copy it." : ` Select the ${props.name} and copy it.`}
        </p>
      </Show>
    </div>
  );
}

/** A value to show; copyable only when it is real rather than a placeholder. */
function Value(props: { value: string; name: string; real: boolean; secret?: string; revealed?: boolean; testId?: string }) {
  return (
    <Show when={props.real} fallback={<div class="mt-2 flex"><code data-testid={props.testId} class={codeClass(props.value)}>{props.value}</code></div>}>
      <CopyValue value={props.value} name={props.name} secret={props.secret} revealed={props.revealed} testId={props.testId} />
    </Show>
  );
}

const HOW_REMOTE_ACCESS = `${DOCS}/macos-host.md#remote-access-tailnet-only`;

/** The menu bar app's public access record, in one line. */
function PublicAccessState(props: { access: McpConnectInfo["public_access"] }) {
  return (
    <Switch>
      <Match when={props.access.state === "on" && props.access}>
        {(on) => <p class="mt-1">Public access is on until {formatTime(on().until)}.</p>}
      </Match>
      <Match when={props.access.state === "off"}>
        <p role="status" class="mt-1 flex items-center gap-1.5 text-foreground">
          <IconWarning class="h-4 w-4 shrink-0 text-amber-500" />
          Public access is off.
        </p>
      </Match>
      <Match when={props.access.state === "unavailable"}>
        <RemoteAccessMissing />
      </Match>
    </Switch>
  );
}

function RemoteAccessMissing() {
  return (
    <p class="mt-1">
      Remote Access is not set up in the menu bar app (<a class={LINK} href={HOW_REMOTE_ACCESS} target="_blank" rel="noreferrer">how</a>).
    </p>
  );
}

/** One step: the action in the foreground, anything after it muted. */
function Step(props: { action: JSX.Element; children?: JSX.Element }) {
  return (
    <li>
      <span class="text-foreground">{props.action}</span>
      {props.children}
    </li>
  );
}

function UrlNote(props: { known: boolean }) {
  return (
    <Show when={!props.known}>
      <p class="mt-1">Copy URL in the menu bar app gives the address; add <code>/mcp</code>.</p>
    </Show>
  );
}

/** The token just created, carried to the connect steps until the page is left; never stored. */
export interface FreshToken {
  id: number;
  label: string;
  token: string;
  readOnly: boolean;
  tailnetOnly: boolean;
}

type Client = "claude-ai" | "claude-code" | "other";

const CLIENTS = [
  { value: "claude-ai", label: "claude.ai" },
  { value: "claude-code", label: "Claude Code" },
  { value: "other", label: "Other clients" },
] as const satisfies readonly SegmentedControlOption<Client>[];

/**
 * The steps to connect one client at a time, with this Timeline's address
 * filled in, and with `fresh`, the token just created, in place of the
 * `<token>` placeholder (masked unless `revealed`).
 */
export default function ConnectClients(props: { fresh: FreshToken | null; revealed: boolean }) {
  const query = useMcpConnectInfo();
  const url = () => (query.data ? mcpServerUrl(query.data.public_url) : null);
  const [chosen, setChosen] = createSignal<Client | null>(null);
  // Until one is picked, a tailnet-only token starts on the clients that can use it; claude.ai cannot.
  const client = (): Client => chosen() ?? (props.fresh?.tailnetOnly ? "other" : "claude-ai");
  const token = () => props.fresh?.token ?? "<token>";
  const secret = () => props.fresh?.token;
  const real = () => props.fresh !== null;

  const urlValue = () => (
    <>
      <Value value={url() ?? PLACEHOLDER_URL} name="URL" real={url() !== null} testId="mcp-server-url" />
      <UrlNote known={url() !== null || !query.data} />
    </>
  );

  return (
    <div class="text-sm text-muted-foreground">
      <SegmentedControl label="Client" options={CLIENTS} value={client()} onChange={setChosen} />

      <Show when={props.fresh}>
        {(fresh) => (
          <p role="status" class="mt-4 rounded-md bg-primary/5 px-3 py-2">
            Filled in with <span class="font-medium text-foreground [overflow-wrap:anywhere]">{fresh().label}</span>, the token you just created.
          </p>
        )}
      </Show>

      <Show when={query.isError}>
        <p role="alert" class="mt-4 text-destructive">Failed to load connection details.</p>
      </Show>

      <div class="mt-4">
        <Switch>
          <Match when={client() === "claude-ai"}>
            <Show
              when={!props.fresh?.tailnetOnly}
              fallback={
                <p role="status" class="text-foreground">
                  claude.ai cannot use this token: it is tailnet only, and claude.ai connects over public access. Create one without Tailnet only for it.
                </p>
              }
            >
              <ol class="list-decimal space-y-3 pl-5 marker:text-muted-foreground">
                <Step action={<>Turn on public access in the menu bar app and wait until its menu reads just “public until …”.</>}>
                  <Show when={query.data}>{(data) => <PublicAccessState access={data().public_access} />}</Show>
                </Step>
                <Step action="In claude.ai, add a custom connector with this URL:">{urlValue()}</Step>
                <Step action="Choose No sign-in.">
                  <p class="mt-1">Sign in now will be tagged Detected; that's expected.</p>
                </Step>
                <Step action={<>Add an <code>authorization</code> header with this value:</>}>
                  <Value value={`Bearer ${token()}`} name="header value" real={real()} secret={secret()} revealed={props.revealed} testId="mcp-header-value" />
                </Step>
                <Step action="Leave the rest as it is and press Add." />
              </ol>
            </Show>
          </Match>
          <Match when={client() === "claude-code"}>
            <p class="mb-3">On a Mac, Claude Code can read the token from your Keychain each time it connects, so its config holds no token.</p>
            <ol class="list-decimal space-y-3 pl-5 marker:text-muted-foreground">
              <Step action="In Terminal, save the token in the Keychain:">
                <Value value={KEYCHAIN_SAVE} name="Keychain command" real testId="mcp-keychain-command" />
                <Show when={props.fresh} fallback={<p class="mt-1">Paste the token at both prompts.</p>}>
                  {(fresh) => (
                    <>
                      <p class="mt-2">Then copy the token and paste it at both prompts:</p>
                      <CopyValue value={fresh().token} secret={fresh().token} revealed={props.revealed} name="token" testId="mcp-claude-code-token" />
                    </>
                  )}
                </Show>
              </Step>
              <Step action="Add Timeline to Claude Code:">
                <Value value={claudeCodeCommand(url() ?? PLACEHOLDER_URL)} name="Claude Code command" real={url() !== null} testId="mcp-claude-code-command" />
                <UrlNote known={url() !== null || !query.data} />
                <p class="mt-1">Needs Claude Code 2.1.327 or later.</p>
              </Step>
            </ol>
            <p class="mt-3">
              Not on a Mac? The <a class={LINK} href={`${DOCS}/mcp.md#claude-code`} target="_blank" rel="noreferrer">guide</a> has another way.
            </p>
          </Match>
          <Match when={client() === "other"}>
            <p class="text-foreground">Point the client at this URL, or at <code>http://127.0.0.1:3001/mcp</code> on the Mac itself:</p>
            {urlValue()}
            <Show when={query.data?.public_access.state === "unavailable"}><RemoteAccessMissing /></Show>
            <p class="mt-3 text-foreground">Have it send this header:</p>
            <Value value={`Authorization: Bearer ${token()}`} name="header" real={real()} secret={secret()} revealed={props.revealed} testId="mcp-tailnet-header" />
            <p class="mt-3">Clients on your tailnet need no public access, and any token works for them, Tailnet only ones included.</p>
          </Match>
        </Switch>
      </div>

      <p class="mt-4">
        Not connecting? See <a class={LINK} href={`${DOCS}/mcp.md#remote-http`} target="_blank" rel="noreferrer">what to check</a>.
      </p>
    </div>
  );
}
