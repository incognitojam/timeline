import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "../db/sqlite";
import { initAppStateDb } from "../db/app-state";
import { MCP_FEEDBACK_LIMITS, recordMcpFeedback } from "./feedback";
import { getMcpSession, pruneMcpRecords, upsertMcpSession } from "./recording";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  initAppStateDb(db);
  upsertMcpSession({ id: "s1", transport: "stdio" }, db);
});

afterEach(() => {
  db.close();
});

const count = () => (db.query("SELECT COUNT(*) AS n FROM mcp_feedback").get() as { n: number }).n;

describe("MCP feedback", () => {
  test("stores the same item once per session", () => {
    const item = { sessionId: "s1", goal: "find a DM", problem: "no filter by person" };
    const first = recordMcpFeedback(db, item);
    expect(first.status).toBe("recorded");
    expect(recordMcpFeedback(db, item)).toEqual({ status: "duplicate", id: (first as { id: number }).id });
    expect(recordMcpFeedback(db, { ...item, toolName: "query_events" }).status).toBe("recorded");
    expect(count()).toBe(2);
  });

  test("a session stores at most its cap", () => {
    for (let i = 0; i < MCP_FEEDBACK_LIMITS.perSession; i++) {
      expect(recordMcpFeedback(db, { sessionId: "s1", goal: "g", problem: `p${i}` }).status).toBe("recorded");
    }
    expect(recordMcpFeedback(db, { sessionId: "s1", goal: "g", problem: "one more" })).toEqual({ status: "capped" });
    upsertMcpSession({ id: "s2", transport: "stdio" }, db);
    expect(recordMcpFeedback(db, { sessionId: "s2", goal: "g", problem: "one more" }).status).toBe("recorded");
    expect(count()).toBe(MCP_FEEDBACK_LIMITS.perSession + 1);
  });

  test("an unknown session is refused", () => {
    expect(() => recordMcpFeedback(db, { sessionId: "nope", goal: "g", problem: "p" })).toThrow();
  });

  test("pruning keeps a session that has feedback", () => {
    recordMcpFeedback(db, { sessionId: "s1", goal: "g", problem: "p" });
    db.exec("UPDATE mcp_sessions SET last_activity_at = datetime('now', '-40 days')");
    expect(pruneMcpRecords(30, db).sessions).toBe(0);
    expect(getMcpSession("s1", db)).not.toBeNull();
    expect(count()).toBe(1);
  });
});
