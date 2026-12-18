import type { Map as MapLibreMap } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { render } from "solid-js/web";
import { sourceLabel } from "@shared/sources";
import type { MapEvent } from "../../lib/api";
import { formatTime } from "../../lib/format";
import { hiddenSources } from "../../lib/hiddenSourcesStore";
import { useMapEventsForDay } from "../../lib/queries";
import { getSourceCssColors } from "../../lib/source-styles";
import { staleContentClass } from "../../lib/stale-content";
import { createColorSchemeSignal } from "../../lib/theme";
import { IconClose } from "../../ui/icons";
import { drawJourneys, journeyBounds } from "../map/journeys";
import type { Journey } from "../map/RouteOutline";
import Map from "../map/Map";
import { getMapStyle, getMarkerColor, HAS_MAP_TILES } from "../map/mapStyles";
import SourceIcon from "../SourceIcon";

interface Props {
  date: string;
  journeys: Journey[];
  focus?: { id: number };
  onShowAll: () => void;
  onClose: () => void;
  onEventClick?: (eventId: number) => void;
}

// Event types that can have location data
const EVENT_TYPE_FILTERS = [
  { key: "location:visit", label: "Visits", defaultEnabled: true },
  { key: "location:transit", label: "Transit", defaultEnabled: true },
  { key: "transaction", label: "Transactions", defaultEnabled: true },
  { key: "activity", label: "Activities", defaultEnabled: true },
] as const;

// Get initial filter state from localStorage or defaults
function getInitialFilters(): Set<string> {
  const stored = localStorage.getItem("timeline:mapFilters");
  if (stored) {
    try {
      return new Set(JSON.parse(stored));
    } catch {
      // Fall through to defaults
    }
  }
  return new Set(EVENT_TYPE_FILTERS.filter((f) => f.defaultEnabled).map((f) => f.key));
}

export default function MapPane(props: Props) {
  const [map, setMap] = createSignal<MapLibreMap | null>(null);
  const [tileError, setTileError] = createSignal<"style" | "tiles">();
  let pane: HTMLDivElement | undefined;
  const focused = createMemo(() => props.journeys.find(item => item.id === props.focus?.id));
  createEffect(on(() => props.focus, focus => {
    if (!focus || !pane) return;
    pane.focus({ preventScroll: true });
    pane.scrollIntoView({ block: "nearest", inline: "nearest" });
  }));
  const [enabledTypes, setEnabledTypes] = createSignal<Set<string>>(getInitialFilters());

  // Track color scheme for map style
  const colorScheme = createColorSchemeSignal();
  createEffect(on(colorScheme, () => setTileError(undefined)));
  const mapStyle = createMemo(() => getMapStyle(colorScheme(), tileError() === "style"));

  // Persist filter changes
  createEffect(on(enabledTypes, (types) => {
    localStorage.setItem("timeline:mapFilters", JSON.stringify([...types]));
  }));

  // Derive types array for query
  const typesArray = () => [...enabledTypes()];

  // Fetch map events for the selected date
  const eventsQuery = useMapEventsForDay(() => props.date, typesArray);

  const mapEventsAreStale = () => eventsQuery.isPlaceholderData;
  const events = createMemo(() => {
    if (eventsQuery.isPending || eventsQuery.isLoadingError || mapEventsAreStale() || !enabledTypes().size) return [];
    return eventsQuery.data?.events.filter(event => !hiddenSources().has(event.source)) ?? [];
  });

  // Store markers for cleanup
  let markers: maplibregl.Marker[] = [];
  let popupDisposers: Array<() => void> = [];

  const clearMarkers = () => {
    markers.forEach((marker) => marker.remove());
    markers = [];
    popupDisposers.forEach((dispose) => dispose());
    popupDisposers = [];
  };

  onCleanup(clearMarkers);

  createEffect(() => {
    const instance = map();
    if (instance) drawJourneys(instance, props.journeys, focused()?.id);
  });

  // A new view request hands the camera back to automatic fitting. Loading
  // another route, refreshing pins or reloading a style keeps a manual view.
  const camera = createMemo(on([() => props.date, () => props.focus, enabledTypes, hiddenSources],
    () => ({ manual: false, fitted: "" })));
  createEffect(() => {
    const instance = map();
    if (!instance) return;
    const selected = focused();
    const routes = props.journeys;
    const pins = events();
    const view = camera();
    const key = selected ? "selected" : JSON.stringify([routes.map(item => item.id).sort(), pins.length > 0]);
    const bounds = selected ? journeyBounds([selected], []) : journeyBounds(routes, pins);
    if (!bounds) {
      view.fitted = "";
      return;
    }
    const fit = () => {
      const container = instance.getContainer();
      if (view.manual || container.clientWidth < 110 || container.clientHeight < 110) return;
      instance.fitBounds(bounds, { padding: 50, maxZoom: selected ? 17 : 15, duration: 0 });
      view.fitted = key;
    };
    if (key !== view.fitted) fit();
    // The pane animates in from zero width. Fit again as it grows unless
    // the user has taken over the camera.
    const resize = instance.on("resize", fit);
    onCleanup(() => resize.unsubscribe());
  });

  createEffect(on([map, events], ([mapInstance, eventList]) => {
    clearMarkers();
    if (!mapInstance) return;
    for (const event of eventList) {
      const color = getMarkerColor(event.type);

      // Create popup with HTML content
      const popupContent = createPopupContent(event);
      popupDisposers.push(popupContent.dispose);
      const popup = new maplibregl.Popup({
        closeButton: true,
        maxWidth: "300px",
        offset: 25,
      }).setDOMContent(popupContent.element);

      // Add click handler for "View in timeline" button when popup opens
      popup.on("open", () => {
        const viewBtn = document.getElementById(`map-event-view-${event.id}`);
        if (viewBtn) {
          viewBtn.onclick = () => {
            props.onEventClick?.(event.id);
          };
        }
      });

      // Create marker with popup attached
      const marker = new maplibregl.Marker({ color })
        .setLngLat([event.longitude, event.latitude])
        .setPopup(popup)
        .addTo(mapInstance);

      // Make marker look clickable
      const el = marker.getElement();
      el.style.cursor = "pointer";

      markers.push(marker);
    }
  }));

  // Toggle a filter type
  const toggleFilter = (key: string) => {
    setEnabledTypes((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return (
    <div ref={pane} role="region" aria-label="Day map" tabIndex={-1} class="h-full flex flex-col outline-none">
      {/* Header with inline filters */}
      <div class="shrink-0 px-3 py-2 border-b border-border bg-card">
        <div class="flex items-center justify-between mb-2">
          <div class="flex items-center gap-2">
            <h2 class="font-medium text-foreground text-sm">Map</h2>
            <span class="text-xs text-muted-foreground">
              <span class={staleContentClass(mapEventsAreStale())} aria-busy={mapEventsAreStale()}>
                {events().length} {events().length === 1 ? "pin" : "pins"}
              </span>
              <Show when={props.journeys.length}>
                {" · "}{props.journeys.length} {props.journeys.length === 1 ? "journey" : "journeys"}
              </Show>
            </span>
            <Show when={focused()}>
              <button type="button" class="px-2 py-1 rounded-md bg-accent text-xs text-primary hover:underline"
                onClick={props.onShowAll}>All day</button>
            </Show>
          </div>
          <button
            onClick={props.onClose}
            class="text-muted-foreground hover:text-foreground p-1 -mr-1"
            title="Close map"
          >
            <IconClose class="w-4 h-4" />
          </button>
        </div>

        {/* Inline filter toggles */}
        <div class="flex items-center gap-3 flex-wrap">
          <For each={EVENT_TYPE_FILTERS}>
            {(filter) => (
              <button
                onClick={() => toggleFilter(filter.key)}
                disabled={mapEventsAreStale()}
                class={`flex items-center gap-1.5 text-xs px-2 py-1 rounded-full transition-colors ${
                  enabledTypes().has(filter.key)
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span
                  class="w-2 h-2 rounded-full"
                  style={{
                    "background-color": getMarkerColor(filter.key),
                    opacity: enabledTypes().has(filter.key) ? 1 : 0.4,
                  }}
                />
                <span>{filter.label}</span>
              </button>
            )}
          </For>
        </div>
      </div>

      {/* Map container */}
      <div class={`relative flex-1 min-h-0 ${staleContentClass(mapEventsAreStale())}`} aria-busy={mapEventsAreStale()}>
        <Map
          class="w-full h-full"
          style={mapStyle()}
          center={focused()?.route.first}
          zoom={focused() ? 13 : undefined}
          onMapReady={setMap}
          onManualMove={() => { camera().manual = true; }}
          onMapError={() => setTileError(error => error ?? (map() ? "tiles" : "style"))}
        />
        <Show when={HAS_MAP_TILES && tileError() !== "style"}>
          <a href="https://www.maptiler.com/" target="_blank" rel="noopener noreferrer"
            class="absolute bottom-9 left-2">
            <img src="https://api.maptiler.com/resources/logo.svg" alt="MapTiler" referrerpolicy="no-referrer" />
          </a>
        </Show>
        <Show when={!HAS_MAP_TILES || tileError()}>
          <p class="absolute top-2 left-2 right-2 text-xs text-muted-foreground bg-card/90 border border-border rounded-sm px-2 py-1 pointer-events-none">
            {!HAS_MAP_TILES ? "No map tiles: VITE_MAPTILER_API_KEY isn't set." :
              tileError() === "style" ? "Street map unavailable. Showing routes and pins only." : "Some map tiles could not load."}
          </p>
        </Show>
      </div>
    </div>
  );
}

// Create popup HTML content for an event
function createPopupContent(event: MapEvent): { element: HTMLElement; dispose: () => void } {
  const time = formatTime(event.timestamp);

  const colors = getSourceCssColors(event.source);

  const title = event.title
    ? `<p style="font-size: 0.875rem; font-weight: 500; color: var(--color-foreground); margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 250px;">${escapeHtml(event.title)}</p>`
    : "";

  const locationName = event.location_name
    ? `<p style="font-size: 0.75rem; color: var(--color-muted-foreground); margin: 0.25rem 0 0 0;">@ ${escapeHtml(event.location_name)}</p>`
    : "";

  const element = document.createElement("div");
  element.innerHTML = `
    <div style="padding: 0.25rem;">
      <div style="display: flex; align-items: flex-start; gap: 0.5rem;">
        <span style="font-size: 0.75rem; color: var(--color-muted-foreground); flex-shrink: 0; width: 3rem;">
          ${time}
        </span>
        <div style="flex: 1; min-width: 0;">
          <div style="display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.25rem;">
            <span style="display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.75rem; padding: 0.125rem 0.375rem; border-radius: 0.25rem; color: ${colors.text}; background: ${colors.bg};">
              <span data-source-icon style="display: inline-flex;"></span>
              ${escapeHtml(sourceLabel(event.source))}
            </span>
            <span style="font-size: 0.75rem; color: var(--color-muted-foreground);">${escapeHtml(event.type)}</span>
          </div>
          ${title}
          ${locationName}
        </div>
      </div>
      <button
        id="map-event-view-${event.id}"
        class="bg-transparent hover:bg-accent transition-colors"
        style="margin-top: 0.5rem; padding: 0.25rem 0.5rem; font-size: 0.75rem; color: var(--color-foreground); border-radius: 0.25rem; border: 1px solid var(--color-border); cursor: pointer; width: 100%;"
      >
        View in timeline
      </button>
    </div>
  `;

  const iconMount = element.querySelector<HTMLElement>("[data-source-icon]");
  if (!iconMount) throw new Error("Map popup source icon mount is missing");
  const dispose = render(() => <SourceIcon source={event.source} class="w-3 h-3" />, iconMount);
  return { element, dispose };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
