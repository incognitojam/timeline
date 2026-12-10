import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpToken } from "../lib/api";
import AgentAccessView from "./AgentAccessView";
import { maskSecret } from "./McpConnectGuide";

const apiMocks = vi.hoisted(() => ({
  fetchMcpTokens: vi.fn(),
  createMcpToken: vi.fn(),
  revokeMcpToken: vi.fn(),
  fetchMcpConnectInfo: vi.fn(),
}));

vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  ...apiMocks,
}));

const SECRET = "tlm_exampleexampleexampleexampleexampleexample";
const writeText = vi.fn();

function token(overrides: Partial<McpToken> = {}): McpToken {
  return {
    id: 1, label: "laptop", read_only: false, tailnet_only: false, created_at: "2026-07-01 10:00:00",
    last_used_at: null, last_client: null, revoked_at: null, ...overrides,
  };
}

beforeEach(() => {
  apiMocks.fetchMcpConnectInfo.mockResolvedValue({ public_url: "https://timeline.example.ts.net", public_access: { state: "off" } });
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function show(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const history = createMemoryHistory();
  history.set({ value: "/agent-access", replace: true });
  const view = render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}>
        <Route path="/agent-access" component={AgentAccessView} />
      </MemoryRouter>
    </QueryClientProvider>
  ));
  return { client, view };
}

async function openForm() {
  fireEvent.click(await screen.findByRole("button", { name: "Create token" }));
  return screen.findByRole("form", { name: "Create a token" });
}

function submit(form: HTMLElement) {
  fireEvent.click(within(form).getByRole("button", { name: "Create token" }));
}

/** The list row for `label`, once it shows its token text. */
function rowWithText(label: string) {
  return vi.waitFor(() => {
    const row = Array.from(document.querySelectorAll("li")).find((li) => within(li).queryByText(label, { exact: true }));
    if (!row) throw new Error(`no row for ${label}`);
    within(row).getByTestId("new-mcp-token");
    return row;
  });
}

async function create(label: string, options: { readOnly?: boolean; tailnetOnly?: boolean } = {}) {
  const form = await openForm();
  fireEvent.input(screen.getByLabelText("Label"), { target: { value: label } });
  if (options.readOnly) fireEvent.click(screen.getByLabelText("Read-only"));
  if (options.tailnetOnly) fireEvent.click(screen.getByLabelText("Tailnet only"));
  submit(form);
  return rowWithText(label);
}

/** A token list the mocked API keeps: create adds to it, revoke marks it. */
function tokenStore(initial: McpToken[] = []) {
  const tokens = [...initial];
  apiMocks.fetchMcpTokens.mockImplementation(async () => ({ tokens: tokens.map((t) => ({ ...t })), env_token_count: 0 }));
  apiMocks.revokeMcpToken.mockImplementation(async (id: number) => {
    const found = tokens.find((t) => t.id === id);
    if (found) found.revoked_at = "2026-07-02 10:00:00";
  });
  return (id: number, secret: string) => apiMocks.createMcpToken.mockImplementationOnce(async (input: { label: string; read_only: boolean; tailnet_only: boolean }) => {
    tokens.unshift(token({ id, label: input.label, read_only: input.read_only, tailnet_only: input.tailnet_only }));
    return { id, token: secret };
  });
}

describe("AgentAccessView", () => {
  it("creates a token inline as an ordinary row that shows its text, and fills it into the connect steps", async () => {
    const willCreate = tokenStore([token()]);
    willCreate(2, SECRET);
    const { client, view } = show();
    expect(await view.findByText("laptop")).toBeTruthy();
    expect(view.getByTestId("mcp-header-value").textContent).toBe("Bearer <token>");

    const form = await openForm();
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Label")));
    // An empty label is refused in the form, not by a disabled button.
    submit(form);
    expect(await screen.findByText("Enter a label.")).toBeTruthy();
    expect(apiMocks.createMcpToken).not.toHaveBeenCalled();

    fireEvent.input(screen.getByLabelText("Label"), { target: { value: "<b>claude-ai</b>" } });
    fireEvent.click(screen.getByLabelText("Read-only"));
    submit(form);

    // Its row is like any other, with Revoke, plus its text, masked: the full token is nowhere in the page.
    const row = await rowWithText("<b>claude-ai</b>");
    expect(apiMocks.createMcpToken).toHaveBeenCalledWith({ label: "<b>claude-ai</b>", read_only: true, tailnet_only: false });
    expect(view.queryByRole("form", { name: "Create a token" })).toBeNull();
    expect(view.queryByRole("dialog")).toBeNull();
    expect(within(row).getByRole("button", { name: "Revoke" })).toBeTruthy();
    expect(within(row).getByTestId("new-mcp-token-value").textContent).toBe(maskSecret(SECRET));
    expect(within(row).getByText("It can't be shown again after you leave this page.", { exact: false })).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(SECRET);
    await vi.waitFor(() => expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Copy token" })));
    expect(within(row.closest("ul") as HTMLElement).getAllByText("<b>claude-ai</b>")).toHaveLength(1);

    // The connect steps use it straight away, masked too.
    expect(view.getByText("the token you just created", { exact: false })).toBeTruthy();
    expect(view.getByText("Public access is off", { exact: false })).toBeTruthy();
    expect(view.getByTestId("mcp-header-value").textContent).toBe(`Bearer ${maskSecret(SECRET)}`);

    // Copying while masked copies the full values.
    fireEvent.click(within(row).getByRole("button", { name: "Copy token" }));
    expect(await view.findByText("Copied token")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Copy header value" }));
    expect(await view.findByText("Copied header value")).toBeTruthy();
    expect(writeText.mock.calls).toEqual([[SECRET], [`Bearer ${SECRET}`]]);

    // One Show reveals it everywhere; Hide masks it again.
    fireEvent.click(within(row).getByRole("button", { name: "Show token" }));
    expect(within(row).getByTestId("new-mcp-token-value").textContent).toBe(SECRET);
    expect(view.getByTestId("mcp-header-value").textContent).toBe(`Bearer ${SECRET}`);
    fireEvent.click(within(row).getByRole("button", { name: "Hide token" }));
    expect(document.body.innerHTML).not.toContain(SECRET);

    // Nothing the query client or storage keeps holds the token, so a later visit cannot show it.
    expect(JSON.stringify(client.getMutationCache().getAll().map(m => m.state))).not.toContain(SECRET);
    expect(JSON.stringify(client.getQueryCache().getAll().map(q => q.state.data))).not.toContain(SECRET);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(SECRET);
  });

  it("shows the text of each token created on the visit, the steps using the newest", async () => {
    const OTHER = "tlm_secondsecondsecondsecondsecondsecondsec";
    const willCreate = tokenStore();
    willCreate(6, SECRET);
    willCreate(7, OTHER);
    const { view } = show();

    const first = await create("laptop");
    fireEvent.click(within(first).getByRole("button", { name: "Show token" }));

    // A second one drops nothing: both rows keep their text. Show holds per token, so the new one starts masked, and focused.
    const second = await create("phone");
    expect(within(first).getByTestId("new-mcp-token-value").textContent).toBe(SECRET);
    expect(within(second).getByTestId("new-mcp-token-value").textContent).toBe(maskSecret(OTHER));
    await vi.waitFor(() => expect(document.activeElement).toBe(within(second).getByRole("button", { name: "Copy token" })));
    expect(view.getByText("Filled in with", { exact: false }).textContent).toBe("Filled in with phone, the token you just created.");
    expect(view.getByTestId("mcp-header-value").textContent).toBe(`Bearer ${maskSecret(OTHER)}`);
  });

  it("shows a new token at once, and drops it on revoke, however long the list takes to refetch", async () => {
    const willCreate = tokenStore();
    willCreate(2, SECRET);
    const { view } = show();
    await view.findByRole("button", { name: "Create token" });
    // From here every list refetch hangs.
    apiMocks.fetchMcpTokens.mockImplementation(() => new Promise(() => {}));
    const row = await create("claude-ai");
    expect(within(row).getByRole("button", { name: "Copy token" })).toBeTruthy();
    expect(view.queryByText("Creating…")).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Revoke") as HTMLButtonElement);
    await vi.waitFor(() => expect(view.queryByTestId("new-mcp-token")).toBeNull());
    expect(document.body.innerHTML).not.toContain(maskSecret(SECRET));
    expect(view.getByTestId("mcp-header-value").textContent).toBe("Bearer <token>");
  });

  it("drops a token's text when the list shows it revoked elsewhere", async () => {
    const willCreate = tokenStore();
    willCreate(2, SECRET);
    const { client } = show();
    await create("claude-ai");
    // Revoked from another tab or the CLI; this page learns it from the list.
    const listed = (await apiMocks.fetchMcpTokens()) as { tokens: McpToken[] };
    apiMocks.fetchMcpTokens.mockResolvedValue({ tokens: listed.tokens.map((t) => ({ ...t, revoked_at: "2026-07-02 10:00:00" })), env_token_count: 0 });
    await client.invalidateQueries();
    await vi.waitFor(() => expect(screen.queryByTestId("new-mcp-token")).toBeNull());
    expect(document.body.innerHTML).not.toContain(maskSecret(SECRET));
  });

  it("drops the text when the page is left", async () => {
    tokenStore()(2, SECRET);
    const { view } = show();
    await create("claude-ai");
    // Claude Code takes the token at the Keychain prompt, so it is there to copy, masked like the rest.
    fireEvent.click(view.getByText("Claude Code"));
    expect((await view.findByTestId("mcp-claude-code-token")).textContent).toBe(maskSecret(SECRET));
    expect(view.getByTestId("mcp-claude-code-command").textContent).not.toContain(SECRET);
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(view.queryByTestId("new-mcp-token")).toBeNull());
    expect(document.body.innerHTML).not.toContain(maskSecret(SECRET));
  });

  it("starts a tailnet-only token on the clients that can use it, and keeps a client picked by hand", async () => {
    const willCreate = tokenStore();
    willCreate(3, SECRET);
    willCreate(4, "tlm_fourthfourthfourthfourthfourthfourthfo");
    const { view } = show();
    // claude.ai is the start, so a tailnet-only token moves to the clients that can use it.
    await create("laptop", { tailnetOnly: true });
    expect(view.getByTestId("mcp-tailnet-header").textContent).toBe(`Authorization: Bearer ${maskSecret(SECRET)}`);
    fireEvent.click(view.getByRole("button", { name: "Copy header" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(`Authorization: Bearer ${SECRET}`));
    // Picked by hand for it, claude.ai says it cannot use it, and the pick holds for the next token.
    fireEvent.click(view.getByText("claude.ai"));
    expect(await view.findByText("claude.ai cannot use this token", { exact: false })).toBeTruthy();
    expect(view.queryByText("Choose No sign-in.")).toBeNull();
    await create("tablet");
    expect(view.getByTestId("mcp-header-value").textContent).toBe(`Bearer ${maskSecret("tlm_fourthfourthfourthfourthfourthfourthfo")}`);
  });

  it("closes the form without creating on Cancel, handing focus back", async () => {
    tokenStore();
    show();
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form", { name: "Create a token" })).toBeNull();
    expect(apiMocks.createMcpToken).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Create token" }));
  });

  it("does not show a token whose create finished after its form was cancelled, even with a new form open", async () => {
    tokenStore();
    let finish: (value: { id: number; token: string }) => void = () => {};
    apiMocks.createMcpToken.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    show();
    const form = await openForm();
    fireEvent.input(screen.getByLabelText("Label"), { target: { value: "slow" } });
    submit(form);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await openForm();
    fireEvent.input(screen.getByLabelText("Label"), { target: { value: "typing" } });
    finish({ id: 4, token: SECRET });
    await vi.waitFor(() => expect(apiMocks.fetchMcpTokens.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByTestId("new-mcp-token")).toBeNull();
    expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("typing");
    expect(document.body.innerHTML).not.toContain(maskSecret(SECRET));
  });

  it("revokes only after confirmation", async () => {
    tokenStore([token()]);
    const { view } = show();

    fireEvent.click(await view.findByRole("button", { name: "Revoke" }));
    expect(apiMocks.revokeMcpToken).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Revoke") as HTMLButtonElement);
    await vi.waitFor(() => expect(apiMocks.revokeMcpToken).toHaveBeenCalledWith(1));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await view.findByText("revoked", { exact: false })).toBeTruthy();
    expect(view.queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("shows when copying fails", async () => {
    tokenStore()(3, SECRET);
    writeText.mockRejectedValue(new Error("denied"));
    show();
    const row = await create("phone");
    fireEvent.click(within(row).getByRole("button", { name: "Copy token" }));
    expect((await within(row).findByRole("alert")).textContent).toBe("Could not copy. Show it, then select it and copy it.");
  });
});
