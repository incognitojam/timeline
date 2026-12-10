import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpConnectInfo } from "../lib/api";
import ConnectClients, { claudeCodeCommand, mcpServerUrl } from "./McpConnectGuide";

const apiMocks = vi.hoisted(() => ({ fetchMcpConnectInfo: vi.fn() }));

vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  ...apiMocks,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function show(info: McpConnectInfo) {
  apiMocks.fetchMcpConnectInfo.mockResolvedValue(info);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(() => <QueryClientProvider client={client}><ConnectClients fresh={null} revealed={false} /></QueryClientProvider>);
}

describe("mcpServerUrl", () => {
  const at = (href: string) => new URL(href) as unknown as Location;
  it("prefers the configured public URL, then a tailnet page address", () => {
    expect(mcpServerUrl("https://timeline.example.ts.net/", at("http://127.0.0.1:3001/mcp-sessions"))).toBe("https://timeline.example.ts.net/mcp");
    expect(mcpServerUrl(null, at("https://timeline.example.ts.net/mcp-sessions"))).toBe("https://timeline.example.ts.net/mcp");
    expect(mcpServerUrl(null, at("http://127.0.0.1:3001/mcp-sessions"))).toBeNull();
  });

  it("uses only an https .ts.net address on the default port, page first", () => {
    const local = at("http://127.0.0.1:3001/mcp-sessions");
    expect(mcpServerUrl("https://other.example.ts.net", at("https://timeline.example.ts.net/x"))).toBe("https://timeline.example.ts.net/mcp");
    for (const configured of ["timeline.example.ts.net", "http://timeline.example.ts.net", "https://timeline.example.com", "https://timeline.example.ts.net:8443"]) {
      expect(mcpServerUrl(configured, local)).toBeNull();
    }
  });
});

describe("claudeCodeCommand", () => {
  const URL = "https://timeline.example.ts.net/mcp";
  const entry = () => JSON.parse(claudeCodeCommand(URL).split("\n")[1]);

  it("passes Claude Code a JSON entry in a quoted heredoc", () => {
    const [first, , last] = claudeCodeCommand(URL).split("\n");
    expect(first).toBe("claude mcp add-json -s user timeline - <<'EOF'");
    expect(last).toBe("EOF");
    expect(entry()).toMatchObject({ type: "http", url: URL });
  });

  // Runs the helper with `security` stubbed to print `item`, or to fail as for a missing item.
  function helper(item: string | null) {
    const security = item === null ? "security() { return 44; }" : "security() { printf '%s\\n' \"$ITEM\"; }";
    return spawnSync("sh", ["-c", `${security}; ${entry().headersHelper}`], { env: { ITEM: item ?? "" }, encoding: "utf8" });
  }

  it("has the helper print the header for a token, and fail silently for anything else", () => {
    const ok = helper("tlm_Ab-9_z");
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ Authorization: "Bearer tlm_Ab-9_z" });
    for (const item of [null, "", "tlm_", 'tlm_a"b', "security add-generic-password -U -a timeline -s timeline-mcp -w"]) {
      const failed = helper(item);
      expect(failed.status, String(item)).not.toBe(0);
      expect(failed.stdout).toBe("");
    }
  });

  it("is the command the user docs give", () => {
    expect(readFileSync(`${import.meta.dirname}/../../../docs/user/mcp.md`, "utf8")).toContain(claudeCodeCommand(URL));
  });
});

describe("ConnectClients", () => {
  it("shows one client's steps at a time, with a token placeholder that cannot be copied", async () => {
    const view = show({ public_url: "https://timeline.example.ts.net", public_access: { state: "off" } });
    expect(await view.findByText("Public access is off", { exact: false })).toBeTruthy();
    expect(view.getByTestId("mcp-server-url").textContent).toBe("https://timeline.example.ts.net/mcp");
    expect(view.getByTestId("mcp-header-value").textContent).toBe("Bearer <token>");
    expect(view.queryByTestId("mcp-tailnet-header")).toBeNull();
    expect(view.getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual(["Copy URL"]);

    fireEvent.click(view.getByText("Other clients"));
    expect((await view.findByTestId("mcp-tailnet-header")).textContent).toBe("Authorization: Bearer <token>");
    expect(view.queryByTestId("mcp-header-value")).toBeNull();
    expect(view.queryByText("Public access is off", { exact: false })).toBeNull();

    fireEvent.click(view.getByText("Claude Code"));
    expect((await view.findByTestId("mcp-claude-code-command")).textContent).toBe(claudeCodeCommand("https://timeline.example.ts.net/mcp"));
    expect(view.getByTestId("mcp-keychain-command").textContent).toBe("security add-generic-password -U -a timeline -s timeline-mcp -w");
    expect(view.getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual(["Copy Keychain command", "Copy Claude Code command"]);
  });

  it("says when public access ends, and falls back to a placeholder URL without a copy button", async () => {
    const view = show({ public_url: null, public_access: { state: "on", until: "2026-07-01T11:00:00.000Z" } });
    expect(await view.findByText("Public access is on until", { exact: false })).toBeTruthy();
    expect(view.getByTestId("mcp-server-url").textContent).toBe("https://<node>.ts.net/mcp");
    expect(view.queryByRole("button")).toBeNull();
  });

  it("says when Remote Access is not set up", async () => {
    const view = show({ public_url: null, public_access: { state: "unavailable" } });
    expect(await view.findAllByText("Remote Access is not set up", { exact: false })).toHaveLength(1);
  });
});
