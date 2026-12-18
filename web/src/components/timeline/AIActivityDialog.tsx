import { CODING_AGENT_SOURCES } from "@shared/grouping";
import { sourceLabel } from "@shared/sources";
import { createResource, For, Match, onCleanup, Show, Switch } from "solid-js";
import { fetchClaudeProjects } from "../../lib/api";
import { getSourceColorStyle } from "../../lib/source-styles";
import Dialog from "../../ui/Dialog";
import SourceIcon from "../SourceIcon";
import { activityView, selectedClaudeProjects, setActivityView, toggleClaudeProject } from "./aiActivity";

const sources = ["t3code", ...CODING_AGENT_SOURCES.filter(id => id !== "t3code").sort((a, b) =>
  sourceLabel(a).localeCompare(sourceLabel(b))), "claude"];

function ClaudeProjects() {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const [data, { refetch }] = createResource(() => fetchClaudeProjects(controller.signal));
  return (
    <div class="mt-1 rounded-lg bg-muted/50 px-3 py-2 text-sm">
      <p class="mb-1 text-xs text-muted-foreground">Only chats linked to checked projects appear.</p>
      <Switch>
        <Match when={data.loading}><p role="status">Loading projects…</p></Match>
        <Match when={data.error}>
          Could not load projects. <button type="button" class="text-primary underline" onClick={() => refetch()}>Retry</button>
        </Match>
        <Match when={data.state === "ready"}>
          <For each={data()?.projects} fallback={<p>No Claude projects imported.</p>}>
            {project => (
              <label class="flex min-h-10 cursor-pointer items-center gap-2">
                <input type="checkbox" checked={selectedClaudeProjects().includes(project.id)} onChange={() => toggleClaudeProject(project.id)} />
                <span class="min-w-0 wrap-anywhere">{project.name}</span>
              </label>
            )}
          </For>
        </Match>
      </Switch>
    </div>
  );
}

export default function AIActivityDialog(props: { onClose: () => void }) {
  return (
    <Dialog open onClose={props.onClose} title="AI activity" class="max-w-md"
      description="Applies to the day timeline in this browser. Sync and search stay the same.">
      <p class="mb-3 text-sm">Project cards show names and counts. Open a card to see thread titles.</p>
      <div class="divide-y divide-border">
        <For each={sources}>
          {source => (
            <label class="flex min-h-13 flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span class="flex items-center gap-2 font-medium">
                <span class="source-icon flex size-6 shrink-0 items-center justify-center rounded-full" style={getSourceColorStyle(source)}>
                  <SourceIcon source={source} class="size-3.5" />
                </span>
                {sourceLabel(source)}
              </span>
              <select
                aria-label={sourceLabel(source)}
                class="min-h-9 w-40 max-w-full rounded-md border border-border bg-background px-2 text-sm"
                value={activityView(source)}
                onChange={event => setActivityView(source, event.currentTarget.value)}
              >
                <option value="all">{source === "claude" ? "All chats" : "All threads"}</option>
                <Show when={source === "t3code"}><option value="top">Top-level threads</option></Show>
                <option value="projects">{source === "claude" ? "Selected projects" : "Projects only"}</option>
                <option value="hidden">Hidden</option>
              </select>
            </label>
          )}
        </For>
      </div>
      <Show when={activityView("claude") === "projects"}><ClaudeProjects /></Show>
    </Dialog>
  );
}
