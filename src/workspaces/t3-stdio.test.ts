import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createMcpHandler } from "../api/mcp-http";
import { createMcpToken, revokeMcpToken } from "../api/mcp-tokens";
import { resolveEnvFilePath } from "../config";
import { deleteSecret, setSecret } from "../config/secrets";
import { getAppStateDb } from "../db/app-state";
import { wrapDatabase } from "../db/pool";
import { initDb } from "../db/schema";
import { Database } from "../db/sqlite";
import { T3_AGENT_KEY } from "./t3-grant";

test("the packaged T3 bridge forwards Timeline tools, closes the session, and cannot reuse revoked Agent access", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-stdio-"));
  using db = new Database(":memory:");
  initDb(db);
  const api = createMcpHandler(wrapDatabase(db), { schedulerEnabled: true });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: request => api.handleMcpRequest(request),
  });
  const label = "T3 stdio test";
  const { id, token } = createMcpToken({ label, tailnetOnly: true, readOnly: false });
  const saved = { AUTH_PASSWORD: process.env.AUTH_PASSWORD, TIMELINE_T3_WEBHOOK_BASE: process.env.TIMELINE_T3_WEBHOOK_BASE };
  let stderr = "";
  async function tools() {
    const transport = new StdioClientTransport({
      command: process.execPath, args: ["--no-env-file", "--no-install", join(dir, "t3-stdio.js"), resolveEnvFilePath()],
      cwd: dir, stderr: "pipe",
    });
    transport.stderr?.on("data", data => { stderr += data; });
    const client = new Client({ name: "t3-test", version: "1" });
    try {
      await client.connect(transport);
      expect(api.getMcpSessionCount()).toBe(1);
      const result = await client.callTool({ name: "query_events", arguments: {} });
      expect(result.content).toEqual([{ type: "text", text: "No events found." }]);
      return (await client.listTools()).tools.map(tool => tool.name);
    } finally {
      await client.close();
    }
  }
  try {
    await Bun.build({ entrypoints: [join(import.meta.dir, "t3-stdio.ts")], outdir: dir, target: "bun" });
    setSecret(T3_AGENT_KEY, JSON.stringify({ port: server.port, token }));
    process.env.AUTH_PASSWORD = "synthetic";
    process.env.TIMELINE_T3_WEBHOOK_BASE = "https://relay.example.com/v1/hooks/0123456789abcdef";
    const names = await tools();
    expect(names).toContain("query_events");
    expect(names).toContain("save_memory_note");
    expect(names).toContain("prepare_discord_follow");
    expect(api.getMcpSessionCount()).toBe(0);
    expect(stderr).toBe("");

    expect(revokeMcpToken(String(id))).toBe(true);
    await expect(tools()).rejects.toThrow("Connection closed");
    expect(api.getMcpSessionCount()).toBe(0);
    expect(stderr).toContain("Timeline MCP disconnected");
    expect(stderr).not.toContain(token);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await server.stop(true);
    deleteSecret(T3_AGENT_KEY);
    getAppStateDb().run("DELETE FROM mcp_sessions WHERE token_label = ?", [label]);
    getAppStateDb().run("DELETE FROM mcp_tokens WHERE id = ?", [id]);
    rmSync(dir, { recursive: true, force: true });
  }
});
