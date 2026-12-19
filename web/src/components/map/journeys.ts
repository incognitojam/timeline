import type { FeatureCollection } from "geojson";
import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { MapEvent } from "../../lib/api";
import type { Journey } from "./RouteOutline";

/** Align separate traces and pins with the same copy of the world at the date line. */
export function journeyBounds(journeys: Journey[], pins: MapEvent[]): [number, number, number, number] | undefined {
  const anchor = journeys[0]?.route.first[0] ?? pins[0]?.longitude;
  if (anchor === undefined) return;
  let west = anchor, east = anchor, south = 90, north = -90;
  function extend(left: number, bottom: number, right = left, top = bottom) {
    const offset = 360 * Math.round(((left + right) / 2 - anchor) / 360);
    west = Math.min(west, left - offset);
    east = Math.max(east, right - offset);
    south = Math.min(south, bottom);
    north = Math.max(north, top);
  }
  for (const { route } of journeys) extend(route.west, route.south, route.east, route.north);
  for (const pin of pins) extend(pin.longitude, pin.latitude);
  return [west, south, east, north];
}

export const journeyColor = (kind: Journey["kind"]) => kind === "drive" ? "#fbbf24" : "#41dfcd";

export function drawJourneys(map: MapLibreMap, journeys: Journey[], focus?: number) {
  const source = "day-journeys";
  const current = map.getSource<GeoJSONSource>(source);
  if (!current && !journeys.length) return;
  const data: FeatureCollection = { type: "FeatureCollection", features: [] };
  // Draw the selected trace last so coincident journeys can't obscure it.
  for (const { id, route, kind } of journeys.toSorted((a, b) => Number(a.id === focus) - Number(b.id === focus))) {
    const color = journeyColor(kind);
    const opacity = focus === undefined || focus === id ? 1 : 0.4;
    data.features.push({
      type: "Feature", properties: { color, opacity },
      geometry: { type: "MultiLineString", coordinates: route.tracks },
    });
    for (const [index, coordinates] of [route.first, route.last[route.last.length - 1]].entries()) {
      data.features.push({
        type: "Feature", properties: { color: index === 0 ? color : "#fff", opacity },
        geometry: { type: "Point", coordinates },
      });
    }
  }
  if (current) {
    void current.setData(data);
    return;
  }
  map.addSource(source, { type: "geojson", data });
  for (const [id, width] of [["journey-outline", 7], ["journey-line", 4]] as const) {
    map.addLayer({
      id, source, type: "line", filter: ["==", "$type", "LineString"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-width": width, "line-opacity": ["get", "opacity"],
        "line-color": id === "journey-outline" ? "#123444" : ["get", "color"],
      },
    });
  }
  map.addLayer({
    id: "journey-ends", source, type: "circle", filter: ["==", "$type", "Point"],
    paint: {
      "circle-radius": 5, "circle-stroke-width": 2, "circle-stroke-color": "#123444",
      "circle-color": ["get", "color"], "circle-opacity": ["get", "opacity"], "circle-stroke-opacity": ["get", "opacity"],
    },
  });
}
