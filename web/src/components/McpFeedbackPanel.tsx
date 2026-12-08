import { A } from "@solidjs/router";
import { createSignal, For, Show } from "solid-js";
import type { McpFeedback } from "../lib/api";
import { useMcpFeedback, useSetMcpFeedbackDealtWith } from "../lib/queries";
import { buildMcpSessionUrl } from "../lib/routes";
import { BUTTON, When } from "./McpTokensPanel";

const DOC_URL = "https://github.com/incognitojam/timeline/blob/main/docs/user/mcp.md#feedback";

function sentBy(item: McpFeedback): string {
  return [item.client_name ?? "Unknown client", item.token_label ?? (item.transport === "stdio" ? "stdio" : null)].filter(Boolean).join(" · ");
}

/** What agents reported with send_feedback, newest first, each linked to the session that sent it. */
export default function McpFeedbackPanel() {
  const [showDealtWith, setShowDealtWith] = createSignal(false);
  // The page shows items older than this id; null is the newest page.
  const [beforeId, setBeforeId] = createSignal<number | null>(null);
  const query = useMcpFeedback(() => ({ includeDealtWith: showDealtWith(), beforeId: beforeId() }));
  const mark = useSetMcpFeedbackDealtWith();
  const items = () => query.data?.feedback ?? [];

  return (
    <section class="mb-8" aria-labelledby="mcp-feedback-heading">
      <div class="flex items-baseline justify-between gap-4">
        <h2 id="mcp-feedback-heading" class="font-display text-lg font-medium">Feedback</h2>
        <label class="flex items-center gap-2 text-sm text-muted-foreground">
          <input type="checkbox" checked={showDealtWith()} onChange={(event) => {
            setShowDealtWith(event.currentTarget.checked);
            setBeforeId(null);
          }} />
          Show dealt with
        </label>
      </div>
      <p class="mt-1 mb-4 text-sm text-muted-foreground">
        What agents reported with <code>send_feedback</code> when the tools got in their way, newest first. Open the session to see the calls that led to it. <a class="underline hover:text-foreground" href={DOC_URL} target="_blank" rel="noreferrer">How feedback works</a>
      </p>

      <Show when={query.isError}>
        <div class="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">Failed to load feedback.</div>
      </Show>
      <Show when={mark.error}>
        {(error) => <p role="alert" class="mb-3 text-xs text-destructive">{error().message}</p>}
      </Show>

      <Show when={query.data}>
        <Show
          when={items().length > 0}
          fallback={
            <div class="rounded-lg bg-card p-4 text-sm text-muted-foreground">
              <Show when={beforeId() === null} fallback={<>No older feedback. <button type="button" class="underline hover:text-foreground" onClick={() => setBeforeId(null)}>Newest</button></>}>
                {showDealtWith() ? "No feedback yet." : "No open feedback."} Agents send it when a tool gets in their way.
              </Show>
            </div>
          }
        >
          <ul class="divide-y divide-border rounded-lg border border-border">
            <For each={items()}>
              {(item) => (
                <li class={`px-3 py-3 text-sm ${item.dealt_with_at ? "opacity-60" : ""}`}>
                  <div class="flex items-start justify-between gap-4">
                    <div class="min-w-0">
                      <div class="font-medium [overflow-wrap:anywhere]">{item.goal}</div>
                      <p class="mt-1 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{item.problem}</p>
                      <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <Show when={item.tool_name}>
                          {(tool) => <code class="rounded-md border border-border px-1.5 py-0.5">{tool()}</code>}
                        </Show>
                        <span><When at={item.created_at} /></span>
                        <A class="underline hover:text-foreground" href={buildMcpSessionUrl(item.session_id)}>{sentBy(item)}</A>
                        <Show when={item.dealt_with_at}>
                          {(at) => <span>dealt with <When at={at()} /></span>}
                        </Show>
                      </div>
                    </div>
                    <button
                      type="button"
                      class={`${BUTTON} shrink-0`}
                      disabled={mark.isPending}
                      onClick={() => mark.mutate({ id: item.id, dealtWith: !item.dealt_with_at })}
                    >
                      {item.dealt_with_at ? "Reopen" : "Dealt with"}
                    </button>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <div class="mt-2 flex justify-end gap-2">
            <Show when={beforeId() !== null}>
              <button type="button" class={BUTTON} onClick={() => setBeforeId(null)}>Newest</button>
            </Show>
            <Show when={items().length >= (query.data?.limit ?? Infinity)}>
              <button type="button" class={BUTTON} onClick={() => setBeforeId(items()[items().length - 1]?.id ?? null)}>Older</button>
            </Show>
          </div>
        </Show>
      </Show>
    </section>
  );
}
