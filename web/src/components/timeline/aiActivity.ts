import { CODING_AGENT_SOURCES } from "@shared/grouping";
import { batch } from "solid-js";
import { createLocalStorageSignal } from "../../lib/createLocalStorageSignal";
import { hiddenSources, toggleHiddenSource } from "../../lib/hiddenSourcesStore";
import type { TimelineEvent } from "../../lib/types";

interface ActivityPreferences {
  views: Record<string, "projects" | "top" | undefined>;
  claudeProjects: string[];
}

function restrictedView(source: string, view: unknown): view is "projects" | "top" {
  if (view === "top") return source === "t3code";
  return view === "projects" && (source === "claude" || CODING_AGENT_SOURCES.some(id => id === source));
}

const [preferences, save] = createLocalStorageSignal<ActivityPreferences>(
  "timeline:aiActivity",
  { views: {}, claudeProjects: [] },
  {
    deserialize(raw) {
      const stored = JSON.parse(raw);
      const views: ActivityPreferences["views"] = {};
      for (const [source, view] of Object.entries(stored?.views ?? {})) {
        if (restrictedView(source, view)) views[source] = view;
      }
      const ids: unknown = stored?.claudeProjects;
      return {
        views,
        claudeProjects: Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [],
      };
    },
  },
);

export function activityView(source: string) {
  return hiddenSources().has(source) ? "hidden" : preferences().views[source] ?? "all";
}

export function setActivityView(source: string, view: string) {
  batch(() => {
    if (view !== "hidden") {
      const views = { ...preferences().views };
      if (view === "all") delete views[source];
      else if (restrictedView(source, view)) views[source] = view;
      else throw new Error("Unknown AI activity view");
      save({ ...preferences(), views });
    }
    if (hiddenSources().has(source) !== (view === "hidden")) toggleHiddenSource(source);
  });
}

export function selectedClaudeProjects() {
  return preferences().claudeProjects;
}

export function toggleClaudeProject(id: string) {
  const selected = selectedClaudeProjects();
  save({ ...preferences(), claudeProjects: selected.includes(id) ? selected.filter(key => key !== id) : [...selected, id] });
}

export function showsProjects(source: string) {
  return preferences().views[source] === "projects";
}

export function includeAIEvent(event: TimelineEvent) {
  if (event.source === "t3code" && preferences().views.t3code === "top") return !event.ai_child;
  if (event.source === "claude" && showsProjects("claude")) {
    return !!event.claude_project_id && selectedClaudeProjects().includes(event.claude_project_id);
  }
  return true;
}
