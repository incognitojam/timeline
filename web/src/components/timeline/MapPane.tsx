import { transactionLabel } from "@shared/transaction";
import type { Map as MapLibreMap } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { render } from "solid-js/web";
import { sourceLabel } from "@shared/sources";
import { MAP_PIN_TYPES, type MapEvent } from "../../lib/api";
import { createLocalStorageSignal } from "../../lib/createLocalStorageSignal";
import { formatTime } from "../../lib/format";
import { hiddenSources } from "../../lib/hiddenSourcesStore";
import { useMapEventsForDay } from "../../lib/queries";
import { getSourceColorStyle, getSourceColorValue } from "../../lib/source-styles";
import { staleContentClass } from "../../lib/stale-content";
import { createColorSchemeSignal } from "../../lib/theme";
import { IconClose } from "../../ui/icons";
import { drawJourneys, journeyBounds, journeyColor } from "../map/journeys";
import type { Journey } from "../map/RouteOutline";
import MapCanvas from "../map/Map";
import { getMapStyle, HAS_MAP_TILES } from "../map/mapStyles";
import SourceIcon from "../SourceIcon";
import LoadError from "../../ui/LoadError";

interface Props {
  date: string;
  journeys: Journey[];
  focus?: { id: number };
  onShowAll: () => void;
  onClose: () => void;
  onEventClick?: (eventId: number) => void;
}

function sameItems<T>(a: T[], b: T[]) {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

export default function MapPane(props: Props) {
  const [map, setMap] = createSignal<MapLibreMap | null>(null);
  const [tileError, setTileError] = createSignal<"style" | "tiles">();
  let pane: HTMLDivElement | undefined;
  const [visibility, setVisibility] = createLocalStorageSignal<Record<string, boolean>>("timeline:mapSources", {}, {
    deserialize: raw => Object.fromEntries(Object.entries(JSON.parse(raw)).filter((pair): pair is [string, boolean] => typeof pair[1] === "boolean")),
  });
  const [legacy] = createLocalStorageSignal<string[]>("timeline:mapFilters", MAP_PIN_TYPES, {
    deserialize: raw => {
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? MAP_PIN_TYPES.filter(type => value.includes(type)) : MAP_PIN_TYPES;
    },
  });
  const availableJourneys = createMemo(() => props.journeys.filter(item => !hiddenSources().has(item.source)));
  const focused = createMemo(() => availableJourneys().find(item => item.id === props.focus?.id));
  createEffect(on(focused, item => {
    if (!item) return;
    if (!visible(item.source)) setVisibility({ ...visibility(), [item.source]: true });
  }));
  createEffect(on(() => props.focus, focus => {
    if (!focus || !pane) return;
    pane.focus({ preventScroll: true });
    pane.scrollIntoView({ block: "nearest", inline: "nearest" });
  }));

  // Track color scheme for map style
  const colorScheme = createColorSchemeSignal();
  createEffect(on(colorScheme, () => setTileError(undefined)));
  const mapStyle = createMemo(() => getMapStyle(colorScheme(), tileError() === "style"));

  const eventsQuery = useMapEventsForDay(() => props.date);
  const mapEventsAreStale = () => eventsQuery.isPlaceholderData;
  const availablePins = createMemo(() => {
    if (eventsQuery.isPending || eventsQuery.isLoadingError || mapEventsAreStale()) return [];
    return eventsQuery.data?.events.filter(event => !hiddenSources().has(event.source)) ?? [];
  });
  const sources = createMemo(() => [...new Set([
    ...availablePins().map(event => event.source),
    ...availableJourneys().map(item => item.source),
  ])].sort((a, b) => sourceLabel(a).localeCompare(sourceLabel(b))));
  // Until the user chooses a source, don't reveal any previously excluded category.
  const excluded = createMemo(() => new Set(availablePins()
    .filter(pin => !legacy().some(type => pin.type === type || pin.type.startsWith(type + ":")))
    .map(pin => pin.source)));
  const visible = (source: string) => visibility()[source] ?? !excluded().has(source);
  const events = createMemo(() => availablePins().filter(event => visible(event.source)), [], { equals: sameItems });
  const journeys = createMemo(() => availableJourneys().filter(item => visible(item.source)), [], { equals: sameItems });
  const pins = createMemo(() => [...Map.groupBy(events(), e => [e.longitude, e.latitude].join(",")).values()]);

  function toggleSource(source: string) {
    const show = !visible(source);
    if (!show && focused()?.source === source) props.onShowAll();
    setVisibility({ ...visibility(), [source]: show });
  }

  function sourceStyle(source: string) {
    const route = availableJourneys().find(item => item.source === source);
    return route ? { "--source-color": journeyColor(route.kind) } : getSourceColorStyle(source);
  }

  createEffect(() => {
    const instance = map();
    if (instance) drawJourneys(instance, journeys(), focused()?.id);
  });

  // A new view request hands the camera back to automatic fitting. Loading
  // another route, refreshing pins or reloading a style keeps a manual view.
  const camera = createMemo(on([() => props.date, () => props.focus, visibility, hiddenSources],
    () => ({ manual: false, fitted: "" })));
  createEffect(() => {
    const instance = map();
    if (!instance) return;
    const selected = focused();
    const routes = journeys();
    const pins = events();
    const view = camera();
    const bounds = selected ? journeyBounds([selected], []) : journeyBounds(routes, pins);
    if (!bounds) {
      view.fitted = "";
      return;
    }
    const key = JSON.stringify([bounds, selected?.id]);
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

  function pin(mapInstance: MapLibreMap, group: MapEvent[]) {
    const event = group[0];
    const element = document.createElement("div");
    element.className = "source-label grid size-8 cursor-pointer place-items-center rounded-full border-2 border-current bg-card shadow-md";
    element.style.setProperty("--source-color", getSourceColorValue(event.source));
    element.setAttribute("role", "button");
    const label = [sourceLabel(event.source), event.title, formatTime(event.timestamp)].filter(Boolean).join(", ");
    element.setAttribute("aria-label", group.length === 1 ? label : label + " and " + (group.length - 1) + " more");
    const disposeIcon = render(() => <>
      <SourceIcon source={event.source} class="size-4" />
      <Show when={group.length > 1}>
        <span class="absolute -right-2 -top-2 rounded-full bg-foreground px-1 text-xs text-background">{group.length}</span>
      </Show>
    </>, element);

    const content = document.createElement("div");
    const disposePopup = render(() => (
      <div class="max-h-[min(45dvh,18rem)] overflow-y-auto divide-y divide-border">
        <For each={group}>{item => (
          <div class="p-1">
            <div class="flex items-center gap-2 text-xs text-muted-foreground">
              {formatTime(item.timestamp)}
              <span class="source-badge inline-flex items-center gap-1 rounded px-1" style={getSourceColorStyle(item.source)}>
                <SourceIcon source={item.source} class="size-3" />{sourceLabel(item.source)}
              </span>
              {transactionLabel(item.type)}
            </div>
            <p class="text-sm font-medium wrap-anywhere">{item.title}</p>
            <Show when={item.location_name}><p class="text-xs text-muted-foreground">@ {item.location_name}</p></Show>
            <button type="button" class="mt-2 w-full rounded border border-border px-2 py-1 text-xs hover:bg-accent"
              onClick={() => props.onEventClick?.(item.id)}>View in timeline</button>
          </div>
        )}</For>
      </div>
    ), content);
    const popup = new maplibregl.Popup({ maxWidth: "300px", offset: 18 }).setDOMContent(content);

    // addTo removes existing keyboard listeners, so attach the popup last.
    const marker = new maplibregl.Marker({ element })
      .setLngLat([event.longitude, event.latitude])
      .addTo(mapInstance)
      .setPopup(popup);

    onCleanup(() => {
      marker.remove();
      disposeIcon();
      disposePopup();
    });
    return null;
  }

  return (
    <div ref={pane} role="region" aria-label="Day map" tabIndex={-1} class="h-full flex flex-col outline-none">
      {/* Header with inline filters */}
      <div class="shrink-0 px-3 py-2 border-b border-border bg-card">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <h2 class="font-medium text-foreground text-sm">Map</h2>
            <span class="text-xs text-muted-foreground">
              <Show when={!eventsQuery.isLoadingError} fallback="Pins unavailable">
                <span class={staleContentClass(mapEventsAreStale())} aria-busy={mapEventsAreStale()}>
                  {events().length} {events().length === 1 ? "pin" : "pins"}
                </span>
              </Show>
              <Show when={journeys().length}>
                {" · "}{journeys().length} {journeys().length === 1 ? "journey" : "journeys"}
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

        <div class="mt-2 flex flex-wrap gap-1.5" classList={{ "min-h-6": eventsQuery.isFetching, "empty:hidden": !eventsQuery.isFetching }}>
          <For each={sources()}>
            {source => (
              <button
                type="button"
                onClick={() => toggleSource(source)}
                aria-pressed={visible(source)}
                class="flex items-center gap-1.5 text-xs px-2 py-1 rounded-full hover:bg-accent aria-pressed:bg-accent aria-[pressed=false]:opacity-60 aria-[pressed=false]:line-through"
              >
                <SourceIcon source={source} class="source-label size-4" style={sourceStyle(source)} />
                {sourceLabel(source)}
              </button>
            )}
          </For>
        </div>
        <Show when={eventsQuery.isLoadingError}>
          <LoadError what="map pins" class="mt-2 text-xs" onRetry={() => eventsQuery.refetch()} />
        </Show>
      </div>

      {/* Map container */}
      <div class={`relative flex-1 min-h-0 ${staleContentClass(mapEventsAreStale())}`} aria-busy={mapEventsAreStale()}>
        <MapCanvas
          class="w-full h-full"
          style={mapStyle()}
          center={focused()?.route.first}
          zoom={focused() ? 13 : undefined}
          onMapReady={setMap}
          onManualMove={() => { camera().manual = true; }}
          onMapError={() => setTileError(error => error ?? (map() ? "tiles" : "style"))}
        />
        <Show keyed when={map()}>
          {instance => <For each={pins()}>{group => pin(instance, group)}</For>}
        </Show>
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
