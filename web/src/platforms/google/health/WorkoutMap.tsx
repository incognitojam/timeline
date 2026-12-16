import "./workout-map.css";
import type { WorkoutRoute } from "@platforms/google/health/shared/exercise";
import type { Map as MapLibreMap } from "maplibre-gl";
import { createSignal, ErrorBoundary, lazy, onCleanup, Show, Suspense } from "solid-js";
import { getMapStyle, HAS_MAP_TILES } from "../../../components/map/mapStyles";
import { fetchWorkoutRoute } from "../../../lib/api";
import { createColorSchemeSignal } from "../../../lib/theme";

const StreetMap = lazy(() => import("../../../components/map/Map"));

function Route(props: { tracks: WorkoutRoute }) {
  const [streets, setStreets] = createSignal(false);
  const [tileError, setTileError] = createSignal(false);
  const theme = createColorSchemeSignal();
  const first = props.tracks[0][0];
  let west = first[0], east = west, south = first[1], north = south;
  // Unwrap longitudes so a walk over the date line stays local.
  const tracks = props.tracks.map(line => line.map(([lng, lat]) => {
    const x = lng - 360 * Math.round((lng - first[0]) / 360);
    west = Math.min(west, x);
    east = Math.max(east, x);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
    return [x, lat];
  }));
  const aspect = Math.cos((north + south) * Math.PI / 360);
  const scale = Math.min(360 / ((east - west) * aspect), 164 / (north - south), 1e8);
  const project = ([x, y]: number[]) => [
    200 + (x - (west + east) / 2) * aspect * scale,
    102 - (y - (north + south) / 2) * scale,
  ].map(value => +value.toFixed(2));
  const path = tracks.map(line => "M" + line.map(project).join("L")).join("");
  const [x, y] = project(first);
  const last = tracks[tracks.length - 1];
  const [endX, endY] = project(last[last.length - 1]);

  function draw(map: MapLibreMap) {
    if (map.getSource("workout-track")) return;
    const fit = () => {
      const style = getComputedStyle(map.getContainer());
      const left = Number.parseFloat(style.getPropertyValue("--route-left"));
      const top = Number.parseFloat(style.getPropertyValue("--route-top"));
      map.fitBounds([west, south, east, north], {
        padding: { left: left + 20, top: top + 20, right: 32, bottom: 32 }, maxZoom: 17, duration: 0,
      });
    };
    fit();
    map.on("resize", fit);
    map.once("style.load", () => map.off("resize", fit));
    map.scrollZoom.disable();
    map.addSource("workout-track", {
      type: "geojson",
      data: { type: "MultiLineString", coordinates: tracks },
    });
    for (const [id, color, width] of [["workout-outline", "#123444", 7], ["workout-route", "#41dfcd", 4]] as const) {
      map.addLayer({ id, type: "line", source: "workout-track", paint: { "line-width": width, "line-color": color },
        layout: { "line-cap": "round", "line-join": "round" } });
    }
    map.addSource("workout-ends", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [first, last[last.length - 1]].map((coordinates, i) => ({
        type: "Feature", geometry: { type: "Point", coordinates }, properties: { start: i === 0 },
      })) },
    });
    map.addLayer({ id: "workout-ends", source: "workout-ends", type: "circle", paint: {
      "circle-radius": 5, "circle-stroke-width": 2, "circle-stroke-color": "#123444",
      "circle-color": ["case", ["get", "start"], "#41dfcd", "#ffffff"],
    } });
  }

  return (
    <>
      <div class="workout-scene pointer-events-auto">
        <Show when={streets()} fallback={
          <svg role="img" aria-label="GPS route with a circle at the start and a square at the finish"
            viewBox="0 0 400 204" class="text-teal-700 dark:text-teal-300">
            <path d={path} fill="none" stroke="currentColor" stroke-width="3" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round" />
            <circle cx={x} cy={y} r="6" class="fill-card" stroke="currentColor" stroke-width="3" />
            <rect x={endX - 5} y={endY - 5} width="10" height="10" rx="2" class="fill-foreground stroke-card" stroke-width="2" />
          </svg>
        }>
          <ErrorBoundary fallback={<p class="absolute bottom-2 right-3" role="alert">Street map unavailable</p>}>
            <Suspense fallback={<p class="absolute bottom-2 right-3">Loading streets…</p>}>
              <StreetMap class="h-full w-full" style={getMapStyle(theme())} onMapReady={draw}
                center={[(west + east) / 2, (north + south) / 2]} zoom={13}
                onMapError={() => setTileError(true)} />
            </Suspense>
          </ErrorBoundary>
        </Show>
      </div>
      <Show when={HAS_MAP_TILES}>
        <button type="button" class="pointer-events-auto py-1 text-primary hover:underline"
          title={streets() ? undefined : "Loads tiles for this area from MapTiler"}
          onClick={() => { setTileError(false); setStreets(!streets()); }}>
          {streets() ? "Show outline" : "Show streets · MapTiler"}
        </button>
        <Show when={tileError()}><p role="status">Some map tiles could not load.</p></Show>
      </Show>
    </>
  );
}

export default function WorkoutMap(props: { id: number }) {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const [tracks, setTracks] = createSignal<WorkoutRoute>();
  const [status, setStatus] = createSignal("Loading route…");
  void fetchWorkoutRoute(props.id, controller.signal).then(result => {
    if (result.tracks?.length) setTracks(result.tracks);
    else setStatus("Route unavailable. Check Google Health location access and wait for the next sync.");
  }).catch(() => {
    if (!controller.signal.aborted) setStatus("Could not load route. Close and reopen to retry.");
  });

  return (
    <Show when={tracks()} fallback={<p class="w-full" role="status">{status()}</p>} keyed>
      {lines => <Route tracks={lines} />}
    </Show>
  );
}
