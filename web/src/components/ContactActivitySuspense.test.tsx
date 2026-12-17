import { fireEvent, render, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createSignal, Suspense } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import ContactConversations from "./ContactConversations";
import ContactPhotoHistory from "./ContactPhotoHistory";
import ContactSpotifySummary from "../platforms/spotify/ContactSpotifySummary";

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    fetchContactSpotifySummary: vi.fn(() => new Promise(() => {})),
    fetchContactConversations: vi.fn(() => new Promise(() => {})),
  };
});

function renderUnderRouteSuspense(component: () => import("solid-js").JSX.Element) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(() => (
    <QueryClientProvider client={queryClient}>
      <Suspense fallback={<div>Loading route...</div>}>
        {component()}
      </Suspense>
    </QueryClientProvider>
  ));
}

describe("contact activity suspense", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("loads saved photos on demand and updates the open history when an avatar finishes loading", async () => {
    const first = Promise.withResolvers<Response>();
    const update = Promise.withResolvers<Response>();
    const fetchPhotos = vi.fn<typeof fetch>().mockReturnValueOnce(first.promise).mockReturnValueOnce(update.promise);
    vi.stubGlobal("fetch", fetchPhotos);
    const [loads, setLoads] = createSignal(0);
    const view = renderUnderRouteSuspense(() => <ContactPhotoHistory contactId={7} photoLoads={loads()} />);
    const summary = view.getByText("Photo history");
    expect(fetchPhotos).not.toHaveBeenCalled();
    fireEvent.click(summary);
    expect(await view.findByText("Loading photos…")).toBeVisible();
    expect(view.queryByText("Loading route...")).toBeNull();
    expect(fetchPhotos).toHaveBeenCalledWith("/api/contacts/7/photos", expect.objectContaining({ credentials: "include" }));
    const old = { id: 1, platform: "github", observedAt: "2025-07-08T14:00:00Z" };
    first.resolve(Response.json({ photos: [old] }));
    expect(await view.findByRole("img", { name: "GitHub profile photo" })).toHaveAttribute("src", "/api/contacts/7/photos/1");
    setLoads(1);
    await waitFor(() => expect(fetchPhotos).toHaveBeenCalledTimes(2));
    expect(view.getByText("GitHub")).toBeVisible();
    update.resolve(Response.json({ photos: [{ id: 2, platform: "discord", observedAt: "2026-07-08T14:00:00Z" }, old] }));
    const current = await view.findByRole("img", { name: "Discord profile photo" });
    expect(current).toHaveAttribute("src", "/api/contacts/7/photos/2");
    expect(view.getAllByRole("listitem")[0]).toHaveTextContent(/DiscordFirst seen .*2026/);
    fireEvent.error(current);
    expect(view.getByText("Unavailable")).toBeVisible();
    fireEvent.click(summary);
    await waitFor(() => expect(view.queryByText("GitHub")).toBeNull());
    setLoads(2);
    expect(fetchPhotos).toHaveBeenCalledTimes(2);
  });

  it("does not suspend the route for pending secondary activity", () => {
    const { queryByText } = renderUnderRouteSuspense(() => (
      <>
        <ContactSpotifySummary contactId={1} />
        <ContactConversations contactId={1} />
      </>
    ));

    expect(queryByText("Loading route...")).not.toBeInTheDocument();
  });
});
