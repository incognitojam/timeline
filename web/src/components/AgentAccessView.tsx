import { A } from "@solidjs/router";
import { createSignal, onCleanup } from "solid-js";
import { ROUTES } from "../lib/routes";
import { IconHub } from "../ui/icons";
import ConnectClients, { type FreshToken } from "./McpConnectGuide";
import McpTokensPanel, { SECTION } from "./McpTokensPanel";

const LINK = "underline underline-offset-2 hover:text-foreground";
const without = (ids: ReadonlySet<number>, id: number) => new Set([...ids].filter((other) => other !== id));

export default function AgentAccessView() {
  // Tokens created on this visit, newest first: their rows show their text and the
  // connect steps fill in the newest. Revoking one drops it; leaving the page drops them all.
  const [created, setCreated] = createSignal<readonly FreshToken[]>([]);
  const [shown, setShown] = createSignal<ReadonlySet<number>>(new Set());
  const newest = () => created()[0] ?? null;
  const toggleShow = (id: number) => setShown(shown().has(id) ? without(shown(), id) : new Set(shown()).add(id));
  const drop = () => setCreated([]);
  window.addEventListener("pagehide", drop);
  onCleanup(() => window.removeEventListener("pagehide", drop));

  return (
    <div class="h-full overflow-auto">
      <div class="mx-auto max-w-4xl px-4 pt-6 pb-12">
        <header class="mb-8 flex items-start gap-3">
          <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm bg-secondary text-secondary-foreground">
            <IconHub class="h-5 w-5" aria-hidden />
          </span>
          <div class="min-w-0">
            <h1 class="font-display text-2xl font-medium">Agent access</h1>
            <p class="mt-1 text-sm text-muted-foreground">
              AI agents such as claude.ai connect to your timeline over MCP, each with its own token. What they did is under{" "}
              <A class={LINK} href={ROUTES.MCP}>Agent activity</A>.
            </p>
          </div>
        </header>

        <div class="space-y-10">
          <McpTokensPanel
            created={created()}
            isShown={(id) => shown().has(id)}
            onCreated={(token) => setCreated([token, ...created()])}
            onToggleShow={toggleShow}
            onRevoked={(id) => setCreated(created().filter((token) => token.id !== id))}
          />

          <section aria-labelledby="agent-connect-heading" class={SECTION}>
            <div class="min-w-0">
              <h2 id="agent-connect-heading" class="text-sm font-medium text-foreground">Connect a client</h2>
              <p class="mt-1 text-xs text-muted-foreground">The steps for one client, with this Timeline's address filled in.</p>
            </div>
            <ConnectClients fresh={newest()} revealed={shown().has(newest()?.id ?? Number.NaN)} />
          </section>
        </div>
      </div>
    </div>
  );
}
