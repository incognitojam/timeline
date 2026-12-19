import "./route-outline.css";
import { createContext, createEffect, onCleanup, useContext } from "solid-js";
import { IconFullscreen } from "../../ui/icons";
import { HAS_MAP_TILES } from "./mapStyles";
import { projectRoute } from "./projectRoute";

export interface Journey {
  id: number;
  source: string;
  kind: "workout" | "drive";
  route: ReturnType<typeof projectRoute>;
}

export interface DayMap {
  register: (journey: Journey) => () => void;
  open: (id: number) => void;
}

export const DayMapContext = createContext<DayMap & { current: (id: number) => boolean }>();

/** Mounted once per saved route. Only cards on the current day contribute to its map. */
export default function RouteOutline(props: {
  id: number;
  source: string;
  kind: Journey["kind"];
  tracks: Parameters<typeof projectRoute>[0];
}) {
  const day = useContext(DayMapContext);
  const route = projectRoute(props.tracks);
  const { path, x, y, endX, endY } = route;
  const drive = props.kind === "drive";
  createEffect(() => {
    if (day?.current(props.id)) onCleanup(day.register({ id: props.id, source: props.source, kind: props.kind, route }));
  });

  const outline = (
    <svg role="img" aria-label={`${drive ? "Drive" : "GPS"} route with a circle at the start and a square at the finish`}
      viewBox="0 0 400 204" fill="none" class="journey-trace pointer-events-none absolute inset-0 h-full w-full">
      <g stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
        <path d={path} stroke-width="5" stroke-opacity=".12" vector-effect="non-scaling-stroke" />
        <path d={path} stroke-width="2" vector-effect="non-scaling-stroke" />
      </g>
      <circle cx={x} cy={y} r="8" class="fill-card" stroke="currentColor" stroke-width="4" />
      <rect x={endX - 8} y={endY - 8} width="16" height="16" rx="3" fill="currentColor" class="stroke-card" stroke-width="3" />
    </svg>
  );
  const classes = `journey-thumbnail journey-outline ${drive ? "text-amber-700 dark:text-amber-300" : "text-teal-700 dark:text-teal-300"}`;
  if (!day) return <div class={classes}>{outline}</div>;
  const label = `Show ${props.kind} on map`;
  return (
    <button type="button" aria-label={label} disabled={!day.current(props.id)} onClick={() => day.open(props.id)}
      title={HAS_MAP_TILES ? `${label} · Loads tiles for this area from MapTiler` : label}
      class={`${classes} group cursor-zoom-in rounded-lg hover:bg-foreground/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring`}>
      {outline}
      <IconFullscreen aria-hidden class="pointer-events-none absolute top-2 right-2 hidden @[40rem]:block size-5 text-foreground opacity-0 group-enabled:group-hover:opacity-90 group-focus-visible:opacity-90" />
    </button>
  );
}
