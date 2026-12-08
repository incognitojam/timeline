import { fireEvent, render } from "@solidjs/testing-library";
import type { ParentProps } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { McpFeedback } from "../lib/api";
import { useMcpFeedback, useSetMcpFeedbackDealtWith } from "../lib/queries";
import McpFeedbackPanel from "./McpFeedbackPanel";

vi.mock("@solidjs/router", () => ({
  A: (props: ParentProps<{ href: string; class?: string }>) => <a href={props.href} class={props.class}>{props.children}</a>,
}));

vi.mock("../lib/queries", () => ({
  useMcpFeedback: vi.fn(),
  useSetMcpFeedbackDealtWith: vi.fn(),
}));

const item: McpFeedback = {
  id: 7,
  session_id: "session-1",
  goal: "Find Alice's last message",
  problem: "query_events has no person filter",
  tool_name: "query_events",
  created_at: "2026-07-03 10:01:00",
  dealt_with_at: null,
  client_name: "Test Client",
  token_label: "laptop",
  transport: "http",
};

describe("McpFeedbackPanel", () => {
  it("lists feedback with a link to its session and marks it dealt with", () => {
    const mutate = vi.fn();
    vi.mocked(useMcpFeedback).mockReturnValue({ data: { feedback: [item], limit: 200 }, isError: false } as unknown as ReturnType<typeof useMcpFeedback>);
    vi.mocked(useSetMcpFeedbackDealtWith).mockReturnValue({ mutate, isPending: false, error: null } as unknown as ReturnType<typeof useSetMcpFeedbackDealtWith>);
    const view = render(() => <McpFeedbackPanel />);

    expect(view.getByText("Find Alice's last message")).toBeTruthy();
    expect(view.getByText("query_events has no person filter")).toBeTruthy();
    expect(view.getByText("Test Client · laptop").getAttribute("href")).toBe("/mcp-sessions/session-1");
    fireEvent.click(view.getByRole("button", { name: "Dealt with" }));
    expect(mutate).toHaveBeenCalledWith({ id: 7, dealtWith: true });
    expect(view.queryByRole("button", { name: "Older" })).toBeNull();
  });

  it("offers older feedback when a page is full", () => {
    vi.mocked(useMcpFeedback).mockReturnValue({ data: { feedback: [item], limit: 1 }, isError: false } as unknown as ReturnType<typeof useMcpFeedback>);
    vi.mocked(useSetMcpFeedbackDealtWith).mockReturnValue({ mutate: vi.fn(), isPending: false, error: null } as unknown as ReturnType<typeof useSetMcpFeedbackDealtWith>);
    const view = render(() => <McpFeedbackPanel />);
    fireEvent.click(view.getByRole("button", { name: "Older" }));
    const params = vi.mocked(useMcpFeedback).mock.calls.at(-1)?.[0];
    expect(params?.()).toEqual({ includeDealtWith: false, beforeId: 7 });
  });
});
