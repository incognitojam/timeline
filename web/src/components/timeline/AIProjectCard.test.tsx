import { groupEvents, IDLE_MINUTES_ENDING_CONVERSATION_CARD } from "@shared/grouping";
import { fireEvent, render } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import type { TimelineEvent } from "../../lib/types";
import { groupAIProjects } from "./aiProjectGroups";
import EventGroup from "./EventGroup";

function message(id: number, overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    id, source: "t3code", source_account: "account-a", source_id: `message-${id}`,
    type: "t3code:message:user", conversation_id: "thread-a", ai_project: "Orchard",
    timestamp: "2026-07-05T10:00:00Z", title: "Orchard: Debug a crash", content: "Sensitive prompt",
    end_timestamp: null, duration_ms: null, people: '["Hidden participant"]', raw_data: "{}",
    location_name: null, latitude: null, longitude: null, tags: null,
    imported_at: "2026-07-06T10:00:00Z", import_batch: null,
    ...overrides,
  };
}

describe("AI project day cards", () => {
  it("keeps titles and prompts out of a highlighted project until it is opened, even with saved expansion", () => {
    const first = message(1, { t3_project_icon: { kind: "emoji", emoji: "🌱" } });
    const second = message(2, { conversation_id: "thread-b", title: "Orchard: Update settings" });
    const answer = message(3, { type: "t3code:message:assistant", timestamp: "2026-07-05T10:12:00Z" });
    const [group] = groupAIProjects([answer, first, second], () => true);
    const open = vi.fn();
    const setRef = vi.fn();
    const { container, getByRole } = render(() => (
      <EventGroup group={group} highlightEventId={3} setEventRef={setRef} defaultExpanded onOpenInWorkspace={open} />
    ));
    const header = getByRole("button", { name: /T3 Code.*2 threads · 3 messages.*Orchard/ });
    expect(header).toHaveTextContent("🌱");
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(setRef).toHaveBeenCalledWith(3, expect.any(HTMLDivElement));
    fireEvent.mouseOver(header);
    expect(container.innerHTML).not.toMatch(/Debug|Update settings|Sensitive prompt|Hidden participant|account-a|thread-a/);
    expect(group.id).not.toContain("account-a");

    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(container.textContent).not.toContain("Sensitive prompt");
    fireEvent.click(getByRole("button", { name: /Update settings/ }));
    expect(open.mock.calls[0][0]).toBe(second);
    const linked = getByRole("button", { name: /Debug a crash/ });
    expect(linked).toHaveAttribute("aria-current", "true");
    fireEvent.click(linked);
    expect(open.mock.calls[1][0]).toBe(answer);
    fireEvent.click(header);
    expect(container.innerHTML).not.toContain("Update settings");
  });

  it("keeps projects with the same shortened label separate", () => {
    const cards = groupAIProjects([message(1), message(2, { t3_project_key: 0, conversation_id: "other" })], () => true);
    expect(cards).toHaveLength(2);
  });

  it("distinguishes untitled threads without using their prompts", () => {
    const codex = { source: "codex", type: "codex:message:user" };
    const first = message(1, { ...codex, title: "Orchard" });
    const second = message(2, { ...codex, title: null, conversation_id: "thread-b" });
    const [group] = groupAIProjects([first, second], () => true);
    const open = vi.fn();
    const { container, getByRole } = render(() => <EventGroup group={group} onOpenInWorkspace={open} />);
    fireEvent.click(getByRole("button", { name: /Orchard/ }));
    expect(container.innerHTML).not.toContain("Sensitive prompt");
    fireEvent.click(getByRole("button", { name: /Thread 1/ }));
    fireEvent.click(getByRole("button", { name: /Thread 2/ }));
    expect(open.mock.calls).toEqual([[first], [second]]);
  });

  it("isolates sources, accounts and same-name Claude projects and omits unlinked chats, memories and project records", () => {
    const claude = { source: "claude", type: "claude:message:user", claude_project_id: "one" };
    const groups = groupAIProjects([
      message(1), message(2, { source_account: "account-b" }), message(3, { ai_project: "Other" }),
      message(4, claude), message(5, { ...claude, claude_project_id: "two" }),
      message(6, { ...claude, claude_project_id: undefined }), message(7, { ...claude, type: "claude:memory" }),
      message(8, { ...claude, type: "claude:project" }), message(9, { ai_project: undefined }),
      message(10, { conversation_id: null }),
    ], () => true);
    expect(groups.map(group => group.events.map(event => event.id))).toEqual([[1], [2], [3], [4], [5]]);
    expect(new Set(groups.map(group => group.id)).size).toBe(5);
    expect(groups[0].summary).toBe("1 thread · 1 message");
  });

  it("respects the idle gap and preserves the original timeline order and ordinary thread groups", () => {
    const event = message(1);
    const start = Date.parse(String(event.timestamp));
    const gap = IDLE_MINUTES_ENDING_CONVERSATION_CARD * 60_000;
    const events = [
      event,
      message(2, { timestamp: new Date(start + gap), conversation_id: "thread-b" }),
      message(3, { timestamp: new Date(start + 2 * gap + 1) }),
      message(4, { source: "codex", type: "codex:message:user", timestamp: new Date(start + 60_000) }),
    ];
    const ordinary = groupEvents(events, { dayTimeline: true });
    const grouped = groupAIProjects(events, source => source === "t3code");
    expect(grouped.map(group => group.events.map(event => event.id))).toEqual([[1, 2], [4], [3]]);
    expect(grouped[1]).toEqual(ordinary.find(group => group.source === "codex"));
    expect(groupAIProjects(events, () => false)).toEqual(ordinary);
    expect(event.conversation_id).toBe("thread-a");
  });
});
