process.env.NODE_ENV = "test";

import { afterAll, expect, test } from "bun:test";
import { getAppStateDb } from "../db/app-state";
import { recordMcpFeedback } from "../mcp/feedback";
import { upsertMcpSession } from "../mcp/recording";
import { app } from "./index";

const SAME_ORIGIN = { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" };

afterAll(() => {
  getAppStateDb().exec("DELETE FROM mcp_sessions WHERE id LIKE 'feedback-route-%'");
});

test("feedback is listed newest first with its session, and marked dealt with from the page only", async () => {
  const db = getAppStateDb();
  upsertMcpSession({ id: "feedback-route-1", transport: "http", clientName: "example-client", tokenLabel: "laptop" }, db);
  const first = recordMcpFeedback(db, { sessionId: "feedback-route-1", goal: "older goal", problem: "older problem" });
  const second = recordMcpFeedback(db, { sessionId: "feedback-route-1", goal: "newer goal", problem: "newer problem", toolName: "run_sql" });
  if (first.status !== "recorded" || second.status !== "recorded") throw new Error("not recorded");
  const list = async (all = false) => (await (await app.request(`/api/mcp/feedback${all ? "?all=1" : ""}`)).json()).feedback as { id: number; goal: string }[];

  const open = await list();
  expect(open.map((f) => f.id)).toEqual([second.id, first.id]);
  expect(open[0]).toMatchObject({ goal: "newer goal", tool_name: "run_sql", session_id: "feedback-route-1", client_name: "example-client", token_label: "laptop", dealt_with_at: null });

  const mark = (id: number, dealt_with: unknown, headers: Record<string, string> = SAME_ORIGIN) =>
    app.request(`/api/mcp/feedback/${id}`, { method: "PATCH", headers, body: JSON.stringify({ dealt_with }) });
  expect((await mark(first.id, true, { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" })).status).toBe(403);
  expect((await mark(first.id, "yes")).status).toBe(400);
  expect((await mark(999_999, true)).status).toBe(404);
  expect((await mark(first.id, true)).status).toBe(200);
  expect((await list()).map((f) => f.id)).toEqual([second.id]);
  expect((await list(true)).map((f) => f.id)).toEqual([second.id, first.id]);
  expect((await mark(first.id, false)).status).toBe(200);
  expect((await list()).map((f) => f.id)).toEqual([second.id, first.id]);
  const older = await (await app.request(`/api/mcp/feedback?all=1&before=${second.id}`)).json();
  expect(older.feedback.map((f: { id: number }) => f.id)).toEqual([first.id]);
  expect((await app.request("/api/mcp/feedback?before=x")).status).toBe(400);
});

test("feedback routes are refused over Funnel", async () => {
  const funnel = { "Tailscale-Funnel-Request": "?1", "X-Forwarded-For": "198.51.100.7" };
  expect((await app.request("/api/mcp/feedback", { headers: funnel })).status).toBe(403);
});
