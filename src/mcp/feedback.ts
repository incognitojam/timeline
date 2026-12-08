/**
 * Feedback agents send about Timeline's MCP tools (send_feedback), kept in
 * app-state.db beside the session that sent it. It is the agent's free text and
 * may quote the user's data, so it stays in this table: never log it.
 */

import type { Database } from "bun:sqlite";

export const MCP_FEEDBACK_LIMITS = { goal: 500, problem: 2000, toolName: 64, perSession: 10 } as const;

export interface McpFeedbackInput {
  sessionId: string;
  goal: string;
  problem: string;
  toolName?: string;
}

export type McpFeedbackResult =
  | { status: "recorded" | "duplicate"; id: number }
  | { status: "capped" };

/**
 * Store one item of feedback for a session. The same item sent again in a
 * session is not stored twice, and a session stores at most
 * MCP_FEEDBACK_LIMITS.perSession items.
 */
export function recordMcpFeedback(db: Database, input: McpFeedbackInput): McpFeedbackResult {
  return db.transaction((): McpFeedbackResult => {
    const toolName = input.toolName ?? null;
    const same = db.prepare(`
      SELECT id FROM mcp_feedback
      WHERE session_id = ? AND goal = ? AND problem = ? AND tool_name IS ?
    `).get(input.sessionId, input.goal, input.problem, toolName) as { id: number } | null;
    if (same) return { status: "duplicate", id: same.id };
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM mcp_feedback WHERE session_id = ?")
      .get(input.sessionId) as { n: number };
    if (n >= MCP_FEEDBACK_LIMITS.perSession) return { status: "capped" };
    const id = Number(db.prepare(`
      INSERT INTO mcp_feedback (session_id, goal, problem, tool_name) VALUES (?, ?, ?, ?)
    `).run(input.sessionId, input.goal, input.problem, toolName).lastInsertRowid);
    return { status: "recorded", id };
  }).immediate();
}

export interface McpFeedbackRow {
  id: number;
  session_id: string;
  goal: string;
  problem: string;
  tool_name: string | null;
  created_at: string;
  dealt_with_at: string | null;
  client_name: string | null;
  token_label: string | null;
  transport: string;
}

/**
 * Feedback older than beforeId (all when omitted), newest first, with the
 * session's client and token; open items only unless includeDealtWith.
 */
export function listMcpFeedback(
  db: Database,
  opts: { includeDealtWith: boolean; limit: number; beforeId?: number },
): McpFeedbackRow[] {
  return db.prepare(`
    SELECT f.id, f.session_id, f.goal, f.problem, f.tool_name, f.created_at, f.dealt_with_at,
      s.client_name, s.token_label, s.transport
    FROM mcp_feedback f JOIN mcp_sessions s ON s.id = f.session_id
    WHERE f.id < ? ${opts.includeDealtWith ? "" : "AND f.dealt_with_at IS NULL"}
    ORDER BY f.id DESC
    LIMIT ?
  `).all(opts.beforeId ?? Number.MAX_SAFE_INTEGER, opts.limit) as McpFeedbackRow[];
}

/** Mark an item dealt with, or open again; false when there is no such item. */
export function setMcpFeedbackDealtWith(db: Database, id: number, dealtWith: boolean): boolean {
  return db.prepare(`UPDATE mcp_feedback SET dealt_with_at = ${dealtWith ? "COALESCE(dealt_with_at, datetime('now'))" : "NULL"} WHERE id = ?`)
    .run(id).changes > 0;
}
