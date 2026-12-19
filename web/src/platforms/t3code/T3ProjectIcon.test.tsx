import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { Suspense } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodingProjectIcon } from "./T3ProjectIcon";

const ICONS = { icons: { example: { kind: "emoji", emoji: "🧵" } } };

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function renderIcon(project: string, client = newClient()) {
  return render(() => (
    <QueryClientProvider client={client}>
      <Suspense fallback={<p>Route loading</p>}>
        <p>Page content</p>
        <CodingProjectIcon project={project} />
      </Suspense>
    </QueryClientProvider>
  ));
}

describe("CodingProjectIcon", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("leaves the page showing while the icons load", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const view = renderIcon("example");

    expect(view.getByText("Page content")).toBeInTheDocument();
    expect(view.queryByText("Route loading")).not.toBeInTheDocument();
  });

  it("shows a set emoji, and T3's monogram for a project without an icon", async () => {
    vi.stubGlobal("fetch", vi.fn(() =>
      Promise.resolve(Response.json(ICONS)),
    ));
    const withIcon = renderIcon("example");
    expect(await withIcon.findByText("🧵")).toBeInTheDocument();
    cleanup();

    const withoutIcon = renderIcon("northwind-ingest");
    expect(await withoutIcon.findByText("NI")).toBeInTheDocument();
  });

  it("leaves the page showing when it mounts with the icons already cached", () => {
    const client = newClient();
    client.setQueryData(["coding", "projectIcons"], ICONS);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const view = renderIcon("example", client);

    expect(view.getByText("Page content")).toBeInTheDocument();
    expect(view.queryByText("Route loading")).not.toBeInTheDocument();
  });

  it("keeps showing loaded icons when a refetch fails", async () => {
    const client = newClient();
    client.setQueryData(["coding", "projectIcons"], ICONS);
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ error: "down" }, { status: 500 })));
    vi.stubGlobal("fetch", fetchMock);
    const view = renderIcon("example", client);

    await waitFor(() => expect(client.getQueryState(["coding", "projectIcons"])?.status).toBe("error"));
    expect(fetchMock).toHaveBeenCalled();
    expect(view.getByText("🧵")).toBeInTheDocument();
  });
});
