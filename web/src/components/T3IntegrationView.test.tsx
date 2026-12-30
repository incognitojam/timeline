import { T3_API, T3_LOCAL_MCP_URL, type T3Integration } from "@shared/t3-integration";
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { afterEach, expect, it, vi } from "vitest";
import { ROUTES } from "../lib/routes";
import T3IntegrationView from "./T3IntegrationView";

afterEach(() => vi.unstubAllGlobals());

const url = "http://localhost:3773/mcp";
const connected: T3Integration = {
  connection: { state: "connected", url, expiresAt: Date.UTC(2027, 0, 15) },
  automatic: false,
  workspaces: [
    { id: "one", title: "Garden", folder: "garden", status: "ready" },
    { id: "two", title: "Garden", folder: "garden--project", status: "missing" },
    { id: "three", title: "Reading list", folder: "reading-list", status: "needs-mcp" },
    { id: "four", title: "Home", folder: "home", status: "conflict" },
    { id: "five", title: "Design", folder: "design", status: "archived" },
  ],
};

function mount(state: T3Integration, callback = "") {
  const history = createMemoryHistory();
  history.set({ value: ROUTES.T3_INTEGRATION + callback, replace: true });
  const fetch = vi.fn(async (_path: string, _options: RequestInit) => Response.json(state));
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  const view = render(() => (
    <QueryClientProvider client={client}>
      <MemoryRouter history={history}>
        <Route path={ROUTES.T3_INTEGRATION} component={T3IntegrationView} />
      </MemoryRouter>
    </QueryClientProvider>
  ));
  const next = (result: object, status = 200) => fetch.mockResolvedValueOnce(Response.json(result, { status }));
  return { ...view, history, fetch, next, client };
}

it("offers the detected address without requiring input and waits for explicit approval to start sign-in", async () => {
  const view = mount({ ...connected, connection: { state: "disconnected", detectedUrl: T3_LOCAL_MCP_URL } });
  const connect = await view.findByText("Connect T3 Code");
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.getByText(/Found T3 Code/)).toBeVisible();
  fireEvent.click(view.getByText("Where do I get a sign-in code?"));
  expect(view.getByText("Copy code only")).toBeVisible();
  expect(view.fetch.mock.calls.map(([path]) => path)).toEqual([T3_API]);
  view.next({ error: "Open T3 Code and retry." }, 503);
  fireEvent.click(connect);
  expect(await view.findByRole("alert")).toHaveTextContent("Open T3 Code and retry.");
  expect(view.fetch).toHaveBeenLastCalledWith(T3_API + "/connect", expect.objectContaining({
    method: "POST", body: JSON.stringify({ url: T3_LOCAL_MCP_URL }),
  }));
});

it("keeps the manual port through a background refresh even when T3 appears on the default port", async () => {
  const view = mount({ ...connected, connection: { state: "disconnected" } });
  const field = await view.findByLabelText("Local T3 Code MCP URL");
  expect(field).toHaveValue(T3_LOCAL_MCP_URL);
  const custom = "http://127.0.0.1:8123/mcp";
  fireEvent.input(field, { target: { value: custom } });
  view.next({ ...connected, connection: { state: "disconnected", detectedUrl: T3_LOCAL_MCP_URL }, workspaces: [] });
  await view.client.refetchQueries();
  await view.findByText(/No workspaces yet/);
  expect(view.getByLabelText("Local T3 Code MCP URL")).toHaveValue(custom);
  view.next({ error: "Unavailable" }, 503);
  fireEvent.click(view.getByText("Connect T3 Code"));
  await view.findByRole("alert");
  expect(view.fetch).toHaveBeenLastCalledWith(T3_API + "/connect", expect.objectContaining({ body: JSON.stringify({ url: custom }) }));
});

it("offers to switch local addresses when reconnecting to a detected custom port", async () => {
  const url = "http://127.0.0.1:8123/mcp";
  const view = mount({ ...connected, connection: { state: "expired", url, detectedUrl: url } });
  await view.findByText("Reconnect T3 Code");
  expect(view.queryByRole("textbox")).toBeNull();
  fireEvent.click(view.getByText("Use another URL"));
  expect(view.getByLabelText("Local T3 Code MCP URL")).toHaveValue(url);
  expect(view.fetch).toHaveBeenCalledTimes(1);
});

it("enables MCP only on the selected folder and rereads the setup after a partial failure", async () => {
  const view = mount(connected, "?connection=connected");
  await view.findByText("garden--project");
  await waitFor(() => expect(view.history.get()).toBe(ROUTES.T3_INTEGRATION));
  expect(view.getByText("Custom settings")).toBeVisible();
  expect(view.getByText("Archived")).toBeVisible();
  view.next({ error: "One project needs attention." }, 409);
  view.next({ ...connected, workspaces: connected.workspaces.slice(0, 1) });
  fireEvent.click(view.getByText("Add to T3"));
  await waitFor(() => expect(view.queryByText("Add to T3")).toBeNull());
  expect(view.fetch).toHaveBeenNthCalledWith(2, T3_API + "/add", expect.objectContaining({
    method: "POST", body: JSON.stringify({ ids: ["two"] }),
  }));
  expect(view.getByRole("alert")).toHaveTextContent("One project needs attention.");
});

it("bulk setup sends only missing projects and those needing MCP", async () => {
  const view = mount(connected);
  const add = await view.findByText("Set up 2 projects");
  view.next({ ok: true });
  fireEvent.click(add);
  expect(view.fetch).toHaveBeenCalledWith(T3_API + "/add", expect.objectContaining({ body: JSON.stringify({ ids: ["two", "three"] }) }));
});

it("lets the owner opt in to future projects without submitting existing folders", async () => {
  const view = mount(connected);
  const checkbox = await view.findByRole("checkbox");
  expect(checkbox).not.toBeChecked();
  view.next({ ok: true });
  view.next({ ...connected, automatic: true });
  fireEvent.click(checkbox);
  await waitFor(() => expect(checkbox).toBeChecked());
  expect(view.fetch.mock.calls.map(([url]) => url)).toEqual([T3_API, T3_API + "/automatic", T3_API]);
  expect(view.fetch.mock.calls[1]?.[1].body).toBe(JSON.stringify({ enabled: true }));
});

it("still offers disconnect when T3 is offline and rechecks projects on retry", async () => {
  const view = mount({ ...connected, error: "Open T3 Code and retry." });
  expect(await view.findByRole("alert")).toHaveTextContent("Open T3 Code");
  expect(view.getByText("Disconnect")).toBeEnabled();
  expect(view.getByText("Set up 2 projects")).toBeDisabled();
  expect(view.getByRole("checkbox")).toBeDisabled();
  view.next(connected);
  fireEvent.click(view.getByText("Try again"));
  await waitFor(() => expect(view.getByText("Enable MCP")).toBeEnabled());
  expect(view.queryByRole("alert")).toBeNull();
});

it("distinguishes an expired grant from revoked agent access and allows disabling automatic setup", async () => {
  const expired = { ...connected, automatic: true, connection: { state: "expired", url } } as const;
  const view = mount(expired);
  await view.findByText("Reconnect T3 Code");
  expect(view.getByLabelText("Local T3 Code MCP URL")).toHaveValue(url);
  expect(view.queryByText("Add to T3")).toBeNull();
  view.next({ ok: true });
  view.next({ ...expired, automatic: false });
  fireEvent.click(view.getByRole("checkbox"));
  await waitFor(() => expect(view.queryByRole("checkbox")).toBeNull());
  expect(view.fetch).toHaveBeenCalledWith(T3_API + "/automatic", expect.objectContaining({ body: JSON.stringify({ enabled: false }) }));
});

it("needs explicit restoration before granting access again", async () => {
  const view = mount({ ...connected, restoreAccess: true });
  const restore = await view.findByText("Restore access");
  expect(view.queryByText("Add to T3")).toBeNull();
  expect(view.getByRole("checkbox")).toBeDisabled();
  view.next({ ok: true });
  view.next(connected);
  fireEvent.click(restore);
  await view.findByText("Enable MCP");
  expect(view.fetch).toHaveBeenCalledWith(T3_API + "/restore", expect.objectContaining({ body: "{}" }));
});

it("shows a permission refusal once, blocks a remote MCP URL and refuses off-origin sign-in", async () => {
  const view = mount({ ...connected, connection: { state: "disconnected" } }, "?connection=permissions");
  const connect = await view.findByText("Connect T3 Code");
  expect(view.getByRole("alert")).toHaveTextContent("Choose Full access");
  const field = view.getByLabelText("Local T3 Code MCP URL");
  fireEvent.input(field, { target: { value: "https://example.com/mcp" } });
  fireEvent.click(connect);
  expect(view.fetch).toHaveBeenCalledTimes(1);
  expect(view.getByRole("alert")).toHaveTextContent("Enter the local MCP URL");
  fireEvent.input(field, { target: { value: url } });
  view.next({ url: "https://example.com/oauth/mcp/authorize" });
  fireEvent.click(connect);
  await view.findByText("Couldn’t start sign-in on this Mac.");
  expect(view.fetch).toHaveBeenCalledWith(T3_API + "/connect", expect.objectContaining({ body: JSON.stringify({ url }) }));
});

it("keeps the manual revocation instructions visible after a local disconnect", async () => {
  const view = mount(connected);
  const button = await view.findByText("Disconnect");
  view.next({ revoked: false });
  view.next({ ...connected, connection: { state: "disconnected" } });
  fireEvent.click(button);
  await view.findByText("Connect T3 Code");
  expect(view.getByRole("alert")).toHaveTextContent("Revoke Timeline in T3 Code");
  expect(view.getByRole("link", { name: "Agent access" })).toHaveAttribute("href", ROUTES.AGENT_ACCESS);
});

it("opens the linked filter and only stops it when pressed", async () => {
  const view = mount(connected);
  await view.findByText("Reading list");
  view.next({ project: "Garden", chat: "Plans", description: "Messages with Alice" });
  view.history.set({ value: ROUTES.T3_INTEGRATION + "?follow=one", replace: true });
  expect(await view.findByText("Garden → Plans")).toBeVisible();
  expect(view.getByText("Messages with Alice")).toBeVisible();
  const path = T3_API + "/filter?id=one";
  expect(view.fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: "GET" }));
  view.next({ stopped: true });
  fireEvent.click(view.getByText("Stop"));
  expect(await view.findByRole("status")).toHaveTextContent("Stopped following");
  expect(view.fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: "DELETE" }));
});
