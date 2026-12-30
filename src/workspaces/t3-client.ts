import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { getSecret } from "../config/secrets";
import { PRODUCT_VERSION } from "../product-version";
import { isLocalT3McpUrl } from "../shared/t3-integration";

export class T3ConnectionError extends Error {
  constructor(readonly reason: "unauthorized" | "permission" | "unavailable" | "unknown_link" | "expired" | "unreachable") {
    super(reason);
  }
}

export const T3_SECRET = "t3-oauth";
export const localUrl = z.string().trim().refine(isLocalT3McpUrl).transform(value => new URL(value).origin + "/mcp");
export const bearer = z.string().regex(/^[!-~]+$/);
export const grant = z.object({ url: localUrl, token: bearer, expiresAt: z.number().int().positive() });

export function readGrant() {
  const stored = getSecret(T3_SECRET);
  if (!stored) return;
  try {
    return grant.parse(JSON.parse(stored));
  } catch {
    throw new Error("Invalid T3 Code connection. Reconnect in Settings.");
  }
}

export function getT3Connection() {
  const value = readGrant();
  if (value && value.expiresAt > Date.now()) return { url: value.url, token: value.token };
}

export function t3ConnectionStatus() {
  const value = readGrant();
  if (!value) return { state: "disconnected" } as const;
  const { url, expiresAt } = value;
  return { state: expiresAt > Date.now() ? "connected" : "expired", url, expiresAt } as const;
}

export type T3Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;
export const T3_TIMEOUT_MS = 25_000;

export async function withT3<T>(
  connection: { url: string; token: string }, signal: AbortSignal | undefined,
  run: (call: T3Call, deadline: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!isLocalT3McpUrl(connection.url)) throw new T3ConnectionError("unavailable");
  const timeout = AbortSignal.timeout(T3_TIMEOUT_MS);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const client = new Client({ name: "timeline", version: PRODUCT_VERSION });
  const endpoint = new URL(connection.url);
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
    fetch(url, init) {
      if (String(url) !== endpoint.href) throw new T3ConnectionError("unavailable");
      return fetch(url, {
        ...init, redirect: "error", signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
      });
    },
  });

  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await client.callTool({ name, arguments: args }, undefined, { signal: deadline });
    // T3 sends declared tool failures as JSON text. Never propagate server messages or settings.
    const first = Array.isArray(result.content) ? result.content[0] : undefined;
    const value: unknown = result.structuredContent ?? (first?.type === "text" ? JSON.parse(first.text) : undefined);
    // Project and thread tools use generic failure codes for peer errors.
    // Diagnose only failed calls, without probing every linked machine on success.
    if (result.isError && args.environmentId) {
      const links = z.object({
        environmentId: z.string(), links: z.array(z.object({ environmentId: z.string(), status: z.string() })),
      }).safeParse(await call("t3_environment_links", {}).catch(() => null));
      if (links.success && links.data.environmentId !== args.environmentId) {
        const peer = links.data.links.find(link => link.environmentId === args.environmentId);
        if (!peer) throw new T3ConnectionError("unknown_link");
        if (peer.status === "expired" || peer.status === "unreachable") throw new T3ConnectionError(peer.status);
      }
    }
    if (typeof value === "object" && value && "code" in value && value.code === "capability_denied") {
      throw new T3ConnectionError("permission");
    }
    if (result.isError) throw new Error("T3 tool failed");
    return value;
  }

  try {
    await client.connect(transport, { signal: deadline });
    return await run(call, deadline);
  } catch (error) {
    if (error instanceof T3ConnectionError) throw error;
    if (error instanceof StreamableHTTPError && error.code === 401) throw new T3ConnectionError("unauthorized");
    if (error instanceof StreamableHTTPError && error.code === 403) throw new T3ConnectionError("permission");
    throw new T3ConnectionError("unavailable");
  } finally {
    await transport.terminateSession().catch(() => undefined);
    await client.close();
  }
}
