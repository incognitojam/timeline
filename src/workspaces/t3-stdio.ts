// Project-local stdio adapter for T3. Only the local Timeline service sees the bearer.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import { agentGrant } from "./t3-grant";

async function bridge() {
  const grant = agentGrant();
  if (!grant) throw new Error("Missing agent access");
  const url = new URL(`http://127.0.0.1:${grant.port}/mcp`);
  const remote = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: "Bearer " + grant.token } },
    fetch(input, init) {
      if (String(input) !== url.href) throw new Error("Unexpected endpoint");
      return fetch(input, { ...init, redirect: "error" });
    },
  });
  const local = new StdioServerTransport();
  let closing = false;
  async function close(code = 0) {
    if (closing) return;
    closing = true;
    if (code) console.error("Timeline MCP disconnected. Check the service and Agent access.");
    setTimeout(() => process.exit(code), 2000).unref();
    try {
      await remote.terminateSession();
    } catch {
      // The service may already have ended the session.
    } finally {
      await Promise.allSettled([remote.close(), local.close()]);
      process.exit(code);
    }
  }
  const fail = () => void close(1);
  let initialize: RequestId | undefined;
  local.onmessage = message => {
    if ("method" in message && message.method === "initialize" && "id" in message) initialize = message.id;
    void remote.send(message).catch(fail);
  };
  remote.onmessage = message => {
    if ("result" in message && message.id === initialize && typeof message.result.protocolVersion === "string") {
      remote.setProtocolVersion(message.result.protocolVersion);
      initialize = undefined;
    }
    void local.send(message).catch(fail);
  };
  local.onerror = fail;
  remote.onerror = () => { if (!closing) console.error("Timeline MCP transport error."); };
  remote.onclose = fail;
  process.stdin.once("end", () => void close());
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
  await remote.start();
  await local.start();
}

if (import.meta.main) {
  if (process.argv[2]) process.env.TIMELINE_ENV_FILE = process.argv[2];
  bridge().catch(() => {
    console.error("Could not start Timeline MCP. Check Agent access.");
    process.exit(1);
  });
}
