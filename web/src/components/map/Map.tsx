import { onMount, onCleanup, createEffect, on } from "solid-js";
import * as maplibregl from "maplibre-gl";
import type { Map as MapLibreMap, MapOptions, StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { DEFAULT_CENTER, DEFAULT_ZOOM } from "./mapStyles";

interface Props {
  class?: string;
  center?: [number, number];
  zoom?: number;
  style: string | StyleSpecification;
  onMapError: () => void;
  onManualMove: () => void;
  onMapReady: (map: MapLibreMap | null) => void;
}

export default function Map(props: Props) {
  let container: HTMLDivElement | undefined;
  let map: MapLibreMap | undefined;
  let resizeObserver: ResizeObserver | undefined;

  onMount(() => {
    if (!container) return;

    const options: MapOptions = {
      container,
      style: props.style,
      attributionControl: { compact: false },
      center: props.center ?? DEFAULT_CENTER,
      zoom: props.zoom ?? DEFAULT_ZOOM,
    };

    map = new maplibregl.Map(options);

    map.on("error", props.onMapError);
    map.on("movestart", event => {
      if (event.originalEvent) props.onManualMove();
    });

    map.on("style.load", () => {
      if (map) props.onMapReady(map);
    });

    // Handle container resize
    resizeObserver = new ResizeObserver(() => {
      map?.resize();
    });
    resizeObserver.observe(container);
  });

  // Handle style changes
  createEffect(
    on(
      () => props.style,
      (newStyle) => {
        if (map) {
          props.onMapReady(null);
          map.setStyle(newStyle, { diff: false });
        }
      },
      { defer: true }
    )
  );

  onCleanup(() => {
    resizeObserver?.disconnect();
    map?.remove();
  });

  return (
    <div
      ref={container}
      class={props.class ?? "w-full h-full"}
    />
  );
}
