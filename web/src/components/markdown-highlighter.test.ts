/// <reference types="node" />
import { readFileSync } from "node:fs";
import type { Theme } from "@pierre/highlights";
import { describe, expect, it } from "vitest";
import { themes } from "./markdown-highlighter";

// Vitest doesn't load CSS, so read the stylesheets that set the clamp and the card colour.
const appCss = readFileSync(`${import.meta.dirname}/../app.css`, "utf8");
const themeCss = readFileSync(`${import.meta.dirname}/../theme.css`, "utf8");

type Rgb = [number, number, number];

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const parseHex = (hex: string): Rgb => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb;

// OKLab conversions from https://bottosson.github.io/posts/oklab/.
function toOklab(rgb: Rgb): Rgb {
  const [r, g, b] = rgb.map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Linear sRGB, which falls outside 0–1 for colours outside the sRGB gamut. */
function oklabToLinear([L, a, b]: Rgb): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** Every colour a theme can give a token: its foreground, syntax and ANSI colours. */
function themeColours(theme: Theme): string[] {
  const style = theme.style as Record<string, unknown>;
  const syntax = Object.values(theme.style.syntax ?? {}).map((s) => (typeof s === "string" ? s : s.color));
  const ansi = Object.entries(style).flatMap(([key, value]) => (key.startsWith("terminal.ansi.") ? [value] : []));
  const colours = [style["editor.foreground"], ...syntax, ...ansi];
  return [...new Set(colours.filter((c): c is string => typeof c === "string").map((c) => c.toLowerCase()))];
}

function match(css: string, pattern: RegExp): string {
  const found = css.match(pattern)?.[1];
  if (!found) throw new Error(`${pattern} not found`);
  return found;
}

// The clamp must also drop alpha: ANSI dim gives tokens half-transparent theme colours.
const [darkTokens, lightTokens] = themeCss.split("@media (prefers-color-scheme: light)");
const schemes = [
  {
    name: "light",
    theme: themes.light,
    card: match(lightTokens, /--color-card:\s*(#[0-9a-f]{6})/i),
    clamp: (l: number) => Math.min(l, Number(match(appCss, /from var\(--hls-light\) min\(l, ([\d.]+)\) c h \/ 1\)/))),
  },
  {
    name: "dark",
    theme: themes.dark,
    card: match(darkTokens, /--color-card:\s*(#[0-9a-f]{6})/i),
    clamp: (l: number) => Math.max(l, Number(match(appCss, /from var\(--hls-dark\) max\(l, ([\d.]+)\) c h \/ 1\)/))),
  },
];

describe("highlighted code contrast", () => {
  it.each(schemes)("gives every $name theme colour 4.5:1 against the card after app.css clamps it", (scheme) => {
    const card = luminance(parseHex(scheme.card).map(toLinear) as Rgb);
    const colours = themeColours(scheme.theme);
    expect(colours.length).toBeGreaterThan(10);
    const failing = colours.flatMap((colour) => {
      expect(colour).toMatch(/^#[0-9a-f]{6}$/);
      const [l, a, b] = toOklab(parseHex(colour));
      const linear = oklabToLinear([scheme.clamp(l), a, b]);
      // An sRGB display clips a colour outside its gamut; a wide-gamut one may show it as it is.
      const clipped = linear.map((c) => Math.min(1, Math.max(0, c))) as Rgb;
      const ratio = Math.min(contrast(luminance(clipped), card), contrast(luminance(linear), card));
      return ratio < 4.5 ? [`${colour}: ${ratio.toFixed(2)}`] : [];
    });
    expect(failing).toEqual([]);
  });

  it("gives text on an ANSI background 4.5:1, whatever the background", () => {
    // app.css picks white text below this background luminance and black above it.
    const cutoff = Number(match(appCss, /from var\(--_bg\) xyz-d65 calc\(clamp\(0, \(([\d.]+) - y\) \* 1e9, 1\)/));
    const textOn = (background: number) => Math.min(1, Math.max(0, (cutoff - background) * 1e9));
    const failing = Array.from({ length: 10001 }, (_, i) => i / 10000).flatMap((background) => {
      const ratio = contrast(textOn(background), background);
      return ratio < 4.5 ? [`luminance ${background}: ${ratio.toFixed(2)}`] : [];
    });
    expect(failing).toEqual([]);
  });
});
