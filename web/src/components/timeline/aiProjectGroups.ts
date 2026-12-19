import { type EventGroupData, groupEvents, isConversationEventType } from "@shared/grouping";
import type { TimelineEvent } from "../../lib/types";

export type DayGroup = EventGroupData<TimelineEvent> & { projectThreads?: TimelineEvent[] };

export function groupAIProjects(events: TimelineEvent[], projectMode: (source: string) => boolean): DayGroup[] {
  // Use the ordinary day grouping and idle gap, but group by project instead of thread.
  const projected: (TimelineEvent & { original?: TimelineEvent })[] = [];
  for (const event of events) {
    if (!projectMode(event.source)) {
      projected.push(event);
      continue;
    }
    const project = event.ai_project;
    if (!project || !event.conversation_id || !isConversationEventType(event.type)) continue;
    if (event.source === "claude" && !event.claude_project_id) continue;
    projected.push({
      ...event,
      original: event,
      conversation_id: JSON.stringify([event.source_account, event.claude_project_id ?? event.t3_project_key ?? project]),
      title: project,
      people: null,
    });
  }

  return groupEvents(projected, { dayTimeline: true }).map(group => {
    if (!group.events[0].original) return group;
    const messages = group.events.map(event => event.original ?? event);
    const threads = new Map<string, TimelineEvent>();
    for (const message of messages) {
      const id = message.conversation_id;
      if (id && !threads.has(id)) threads.set(id, message);
    }
    return {
      ...group,
      id: `ai-project:${messages[0].id}`,
      events: messages,
      projectThreads: [...threads.values()],
      summary: `${threads.size} thread${threads.size === 1 ? "" : "s"} · ${messages.length} message${messages.length === 1 ? "" : "s"}`,
    };
  });
}
