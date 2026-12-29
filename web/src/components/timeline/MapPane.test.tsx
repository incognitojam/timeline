import { fireEvent, render, waitFor } from "@solidjs/testing-library";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { queryKeys } from "../../lib/queries";
import { projectRoute } from "../map/projectRoute";
import type { Journey } from "../map/RouteOutline";
import MapPane from "./MapPane";

const listeners = new Map<string, (event?: object) => void>();
const fit = vi.fn();
const setStyle = vi.fn();
const setData = vi.fn();

vi.mock("maplibre-gl", () => ({
  Map: class {
    on(name: string, handler: () => void) {
      listeners.set(name, handler);
      return { unsubscribe: () => listeners.delete(name) };
    }
    getSource() { return { setData }; }
    getContainer() { return { clientWidth: 300, clientHeight: 500 }; }
    fitBounds = fit;
    setStyle = setStyle;
    remove() {}
  },
  Popup: class {
    setDOMContent() { return this; }
    on() {}
  },
  Marker: class {
    setLngLat() { return this; }
    setPopup() { return this; }
    addTo() { return this; }
    getElement() { return document.createElement("div"); }
    remove() {}
  },
}));

vi.mock("../map/mapStyles", async original => ({
  ...await original<typeof import("../map/mapStyles")>(),
  HAS_MAP_TILES: true,
  getMapStyle: (theme: string, offline: boolean) => offline ? { version: 8, sources: {}, layers: [] } : theme,
}));

afterEach(() => {
  listeners.clear();
  localStorage.removeItem("timeline:mapSources");
  localStorage.removeItem("timeline:mapFilters");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a manual view across late journeys, pin refreshes, resizes and style changes until a new view is requested", async () => {
  const media = new EventTarget();
  vi.stubGlobal("matchMedia", () => media);
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  const pin = {
    id: 3, source: "google-location", type: "location:visit", title: "Park", location_name: null,
    timestamp: "2026-01-01T09:00:00Z", latitude: 4, longitude: 5,
  };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ events: [], count: 0 }))
    .mockResolvedValueOnce(Response.json({ events: [pin], count: 1 })));
  const client = new QueryClient();
  const [focus, setFocus] = createSignal<{ id: number }>();
  const [journeys, setJourneys] = createSignal<Journey[]>([
    { id: 1, source: "google-health", kind: "workout", route: projectRoute([[[0, 0], [1, 1]]]) },
  ]);
  const view = render(() => (
    <QueryClientProvider client={client}>
      <MapPane date="2026-01-01" journeys={journeys()} focus={focus()} onShowAll={() => setFocus(undefined)} onClose={() => {}} />
    </QueryClientProvider>
  ));
  listeners.get("error")?.();
  expect(view.getByText(/Street map unavailable/)).toBeVisible();
  expect(setStyle).toHaveBeenLastCalledWith({ version: 8, sources: {}, layers: [] }, { diff: false });
  listeners.get("style.load")?.();
  expect(fit).toHaveBeenCalledOnce();
  listeners.get("movestart")?.({ originalEvent: new Event("pointermove") });
  setJourneys(items => [...items, { id: 2, source: "comma", kind: "drive", route: projectRoute([[[2, 2], [3, 3]]]) }]);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await client.invalidateQueries({ queryKey: queryKeys.mapEventsRoot() });
  expect(await view.findByText("1 pin")).toBeVisible();
  expect(new URL(vi.mocked(fetch).mock.calls[0][0].toString(), "https://example.com").searchParams.get("types"))
    .toBe("location:visit,location:transit,transaction,activity");
  media.dispatchEvent(Object.assign(new Event("change"), { matches: true }));
  listeners.get("style.load")?.();
  expect(view.queryByText(/Street map unavailable/)).toBeNull();
  expect(setStyle).toHaveBeenLastCalledWith("dark", { diff: false });
  listeners.get("resize")?.();
  await waitFor(() => expect(setData.mock.lastCall?.[0].features).toHaveLength(6));
  expect(fit).toHaveBeenCalledOnce();

  setFocus({ id: 1 });
  expect(fit.mock.lastCall?.[0]).toEqual([0, 0, 1, 1]);
  listeners.get("movestart")?.({ originalEvent: new Event("wheel") });
  fireEvent.click(view.getByRole("button", { name: "All day" }));
  expect(fit.mock.lastCall?.[0]).toEqual([0, 0, 5, 4]);
});

it("says when the day's pins failed to load, and keeps loaded pins when a later refresh fails", async () => {
  const pin = {
    id: 3, source: "google-location", type: "location:visit", title: "Park", location_name: null,
    timestamp: "2026-01-01T09:00:00Z", latitude: 4, longitude: 5,
  };
  const outage = () => Response.json({ error: "Synthetic outage" }, { status: 503 });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(outage())
    .mockResolvedValueOnce(Response.json({ events: [pin], count: 1 }))
    .mockResolvedValueOnce(outage()));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(() => (
    <QueryClientProvider client={client}>
      <MapPane date="2026-01-01" journeys={[]} onShowAll={() => {}} onClose={() => {}} />
    </QueryClientProvider>
  ));
  expect(await view.findByRole("alert")).toHaveTextContent("Couldn’t load map pins.");
  expect(view.queryByText("0 pins")).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  expect(await view.findByText("1 pin")).toBeVisible();
  await client.refetchQueries({ queryKey: queryKeys.mapEventsRoot() });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(view.getByText("1 pin")).toBeVisible();
  expect(view.queryByRole("alert")).toBeNull();
});
