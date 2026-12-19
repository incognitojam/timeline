import { deriveT3ProjectIcon, type T3ProjectIcon as Icon, type T3ProjectIconColor } from "@platforms/t3code/shared/project-icon";
import { createResource, type JSX, Match, Show, Suspense, Switch } from "solid-js";
import { useCodingProjectIcons } from "../../lib/queries";

// T3 Code's own classes for each colour, so an icon looks as it does there.
const COLOR_CLASSES: Record<T3ProjectIconColor, string> = {
  gray: "text-gray-600 dark:text-gray-400",
  red: "text-red-600 dark:text-red-400",
  orange: "text-orange-600 dark:text-orange-400",
  amber: "text-amber-600 dark:text-amber-400",
  yellow: "text-yellow-600 dark:text-yellow-400",
  lime: "text-lime-600 dark:text-lime-400",
  green: "text-green-600 dark:text-green-400",
  emerald: "text-emerald-600 dark:text-emerald-400",
  teal: "text-teal-600 dark:text-teal-400",
  cyan: "text-cyan-600 dark:text-cyan-400",
  sky: "text-sky-600 dark:text-sky-400",
  blue: "text-blue-600 dark:text-blue-400",
  indigo: "text-indigo-600 dark:text-indigo-400",
  violet: "text-violet-600 dark:text-violet-400",
  purple: "text-purple-600 dark:text-purple-400",
  fuchsia: "text-fuchsia-600 dark:text-fuchsia-400",
  pink: "text-pink-600 dark:text-pink-400",
  rose: "text-rose-600 dark:text-rose-400",
};

// T3 Code's fallback for a name its Lucide version doesn't have.
const FALLBACK_LUCIDE = "folder-code";

// The whole Lucide set loads as one chunk, the first time a project uses it.
async function loadLucideSvg(name: string): Promise<{ viewBox: string; body: string }> {
  const [{ icons }, { getIconData }, { iconToSVG }] = await Promise.all([
    import("@iconify-json/lucide"),
    import("@iconify/utils/lib/icon-set/get-icon"),
    import("@iconify/utils/lib/svg/build"),
  ]);
  // T3 saves the name kebab-cased from Lucide's export, which splits
  // `Grid2x2` into `grid-2x-2`; Iconify names it `grid-2x2`.
  const data =
    getIconData(icons, name) ??
    getIconData(icons, name.replace(/(\d)x-(\d)/g, "$1x$2")) ??
    getIconData(icons, FALLBACK_LUCIDE);
  if (!data) throw new Error(`Lucide icon set has no ${FALLBACK_LUCIDE}`);
  const svg = iconToSVG(data);
  return { viewBox: svg.attributes.viewBox, body: svg.body };
}

function LucideIcon(props: { name: string; class: string }): JSX.Element {
  const [svg] = createResource(() => props.name, loadLucideSvg);
  // Reading the resource only once it's ready keeps a loading or failed chunk
  // from suspending or erroring the page around a decorative icon; the space
  // stays empty instead.
  const ready = () => (svg.state === "ready" ? svg() : undefined);
  return (
    <svg
      viewBox={ready()?.viewBox ?? "0 0 24 24"}
      class={props.class}
      aria-hidden="true"
      // Trusted markup from the bundled Lucide set.
      innerHTML={ready()?.body ?? ""}
    />
  );
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// T3 Code's monogram tile, drawn in a 16-unit square (its PROJECT_MONOGRAM_TILE).
function Monogram(props: { text: string; class: string }): JSX.Element {
  const width = () => (Array.from(segmenter.segment(props.text)).length === 1 ? 6 : 12);
  return (
    <svg
      viewBox="0 0 16 16"
      class={`${props.class} shrink-0 overflow-hidden font-mono select-none`}
      style={{ "border-radius": "25%", "background-color": "color-mix(in srgb, currentColor 14%, transparent)" }}
      aria-hidden="true"
    >
      <text
        x="8"
        y="10.8"
        text-anchor="middle"
        fill="currentColor"
        font-size="8.25"
        font-weight="700"
        textLength={width()}
        lengthAdjust="spacingAndGlyphs"
        text-rendering="geometricPrecision"
      >
        {props.text}
      </text>
    </svg>
  );
}

/** A project's T3 Code icon. `size` is its Tailwind size class. */
function T3ProjectIconGlyph(props: { icon: Icon; size?: string }): JSX.Element {
  const size = () => props.size ?? "size-4";
  return (
    <Switch>
      <Match when={props.icon.kind === "lucide" && props.icon}>
        {(icon) => <LucideIcon name={icon().name} class={`${size()} shrink-0 ${COLOR_CLASSES[icon().color]}`} />}
      </Match>
      <Match when={props.icon.kind === "emoji" && props.icon}>
        {(icon) => (
          <span
            class={`${size()} shrink-0 inline-flex items-center justify-center leading-none [container-type:size]`}
            aria-hidden="true"
          >
            <span class="text-[length:80cqh] leading-none">{icon().emoji}</span>
          </span>
        )}
      </Match>
      <Match when={props.icon.kind === "monogram" && props.icon}>
        {(icon) => <Monogram text={icon().text} class={`${size()} ${COLOR_CLASSES[icon().color]}`} />}
      </Match>
    </Switch>
  );
}

export function DayProjectIcon(props: { project: string; icon?: Icon }) {
  return <T3ProjectIconGlyph icon={props.icon ?? deriveT3ProjectIcon(props.project)} />;
}

/**
 * A coding project's icon from T3 Code, or the monogram T3 would generate for
 * it when it has none. Shows nothing until the icons first load, or if they
 * never do.
 */
export function CodingProjectIcon(props: { project: string; size?: string }): JSX.Element {
  const icons = useCodingProjectIcons();
  // Solid Query's `data` suspends while its resource is pending, even with
  // cached data, so the icon has its own boundary instead of the route's.
  const icon = () => {
    const data = icons.data;
    return data ? (Object.hasOwn(data.icons, props.project) ? data.icons[props.project] : deriveT3ProjectIcon(props.project)) : null;
  };
  return (
    <Suspense fallback={null}>
      <Show when={icon()}>{(resolved) => <T3ProjectIconGlyph icon={resolved()} size={props.size} />}</Show>
    </Suspense>
  );
}
