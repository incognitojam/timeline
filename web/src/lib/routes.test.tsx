import { Route, MemoryRouter, createMemoryHistory, useParams } from "@solidjs/router";
import { render } from "@solidjs/testing-library";
import { describe, expect, test } from "vitest";
import {
  buildConversationUrl,
  buildHealthUrl,
  buildTimelineUrl,
  navigationItemForPath,
  ROUTES,
  safeDecode,
} from "./routes";

function ConversationParamProbe() {
  const params = useParams();
  return <div data-testid="conversation-id">{safeDecode(params.conversationId ?? "")}</div>;
}

describe("buildConversationUrl", () => {
  test("round-trips slash-bearing conversation ids through the router", () => {
    const conversationId = "inbox/alice_123456";
    const history = createMemoryHistory();
    history.set({
      value: buildConversationUrl("instagram", conversationId, 42),
      replace: true,
    });

    const { getByTestId } = render(() => (
      <MemoryRouter history={history}>
        <Route path={ROUTES.CONVERSATION} component={ConversationParamProbe} />
      </MemoryRouter>
    ));

    expect(getByTestId("conversation-id").textContent).toBe(conversationId);
  });
});

describe("buildTimelineUrl", () => {
  test("uses the root route as the timeline route", () => {
    expect(buildTimelineUrl()).toBe("/");
    expect(buildTimelineUrl({ date: "2026-07-07" })).toBe("/?date=2026-07-07");
    expect(buildTimelineUrl({ date: "2026-07-07", eventId: 42 })).toBe("/?date=2026-07-07#event-42");
  });
});

describe("buildHealthUrl", () => {
  test("preserves canonical health window state", () => {
    expect(buildHealthUrl({
      section: "activity",
      view: "month",
      mode: "recent",
      anchor: "2026-08-12",
    })).toBe("/health?section=activity&view=month&mode=recent&anchor=2026-08-12");
  });
});

describe("navigation hierarchy", () => {

  test.each([
    ["/", "Timeline"],
    ["/event/42", "Timeline"],
    ["/contacts?id=1", "People"],
    ["/conversations", "Messages"],
    ["/conversation/discord/study-group", "Messages"],
    ["/servers", "Messages"],
    ["/server/discord/123", "Messages"],
    ["/search", "Search"],
    ["/health", "Health"],
    ["/coding", "Coding"],
    ["/coding/project/timeline", "Coding"],
    ["/coding/conversations", "Coding"],
    ["/conversation/claude-code/session-1", "Coding"],
    ["/conversation/codex/session-1", "Coding"],
    ["/ai-chats", "AI chats"],
    ["/conversation/chatgpt/chat-1", "AI chats"],
    ["/conversation/claude/chat-1", "AI chats"],
    ["/music", "Music"],
    ["/music/playlist/focus", "Music"],
    ["/sync", "Sync"],
    ["/sync/discord", "Sync"],
    ["/settings", "Settings"],
    ["/settings/integrations/t3", "Settings"],
    ["/recordings", "Recordings"],
    ["/attachments", "Attachments"],
    ["/agent-access", "Agent access"],
    ["/mcp-sessions", "Agent activity"],
    ["/mcp-sessions/session-1", "Agent activity"],
    ["/eval", "Evaluations"],
  ])("maps %s to %s", (url, label) => {
    expect(navigationItemForPath(new URL(url, "https://example.com").pathname)?.label).toBe(label);
  });
});
