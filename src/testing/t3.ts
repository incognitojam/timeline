type Tool = { name: string; arguments: Record<string, unknown> };
export function fakeT3(call: (tool: Tool) => unknown) {
  const calls: Tool[] = [];
  let closed = 0;
  const connection = { url: "", token: "synthetic" };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/mcp" || req.headers.get("authorization") !== "Bearer " + connection.token) {
        return new Response(null, { status: 401 });
      }
      if (req.method === "DELETE" && req.headers.get("mcp-session-id") === "test") {
        closed++;
        return new Response(null, { status: 204 });
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await req.json() as { id: number; method: string; params: Tool };
      const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": "test" } });
      if (method === "initialize") return respond({
        protocolVersion: "2025-11-25", serverInfo: { name: "T3", version: "1" }, capabilities: { tools: {} },
      });
      if (req.headers.get("mcp-session-id") !== "test") return new Response(null, { status: 404 });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      calls.push(params);
      const result = call(params);
      if (result instanceof Response) return result;
      if (result instanceof Error) return respond({ isError: true, content: [{ type: "text", text: JSON.stringify({ code: result.message }) }] });
      if (params.name === "t3_project_list") {
        const envelope = { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } };
        return new Response(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return respond({ content: [], structuredContent: result });
    },
  });
  connection.url = new URL("/mcp", server.url).href;
  return {
    calls, closed: () => closed, connection,
    [Symbol.dispose]: () => server.stop(true),
  };
}
