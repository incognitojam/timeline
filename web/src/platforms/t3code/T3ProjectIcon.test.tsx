import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { cleanup, render } from "@solidjs/testing-library";
import { Suspense } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodingProjectIcon } from "./T3ProjectIcon";

function renderIcon(project: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
      Promise.resolve(Response.json({ icons: { example: { kind: "emoji", emoji: "🧵" } } })),
    ));
    const withIcon = renderIcon("example");
    expect(await withIcon.findByText("🧵")).toBeInTheDocument();
    cleanup();

    const withoutIcon = renderIcon("northwind-ingest");
    expect(await withoutIcon.findByText("NI")).toBeInTheDocument();
  });
});
