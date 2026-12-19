/**
 * The icon a T3 Code project was given in T3's settings, as stored in
 * `projection_projects.project_icon_json` and copied to `raw_data.project_icon`.
 * Colours are T3's palette, which reuses Tailwind's colour names.
 */
export const T3_PROJECT_ICON_COLORS = [
  "gray", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal",
  "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
] as const;

export type T3ProjectIconColor = (typeof T3_PROJECT_ICON_COLORS)[number];

export type T3ProjectIcon =
  | { kind: "lucide"; name: string; color: T3ProjectIconColor }
  | { kind: "emoji"; emoji: string }
  | { kind: "monogram"; text: string; color: T3ProjectIconColor };

function isColor(value: unknown): value is T3ProjectIconColor {
  return typeof value === "string" && (T3_PROJECT_ICON_COLORS as readonly string[]).includes(value);
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Validate a stored icon. Kinds T3 adds later, and malformed values, read as
 * no icon. Older T3 versions stored a monogram as a lucide icon with
 * `monogramText`/`monogram`; T3 shows those as the monogram, and so do we.
 */
export function parseT3ProjectIcon(value: unknown): T3ProjectIcon | null {
  if (typeof value !== "object" || value === null) return null;
  const icon = value as Record<string, unknown>;
  switch (icon.kind) {
    case "lucide": {
      if (!isColor(icon.color)) return null;
      const monogram = nonEmpty(icon.monogramText) ?? nonEmpty(icon.monogram);
      if (monogram) return { kind: "monogram", text: monogram, color: icon.color };
      const name = nonEmpty(icon.name);
      return name && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ? { kind: "lucide", name, color: icon.color } : null;
    }
    case "emoji": {
      const emoji = nonEmpty(icon.emoji);
      return emoji ? { kind: "emoji", emoji } : null;
    }
    case "monogram": {
      const text = nonEmpty(icon.text);
      return text && isColor(icon.color) ? { kind: "monogram", text, color: icon.color } : null;
    }
    default:
      return null;
  }
}

function normalizeProjectName(name: string): string {
  return name.normalize("NFKC").trim();
}

function deriveMonogram(name: string): string {
  const words = normalizeProjectName(name).match(/[\p{L}\p{N}]+/gu) ?? [];
  const firstWord = words[0];
  if (!firstWord) return "PR";
  const glyphs = Array.from(firstWord);
  const first = glyphs[0] ?? "P";
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? Array.from(words.at(-1) ?? "")[0] : glyphs.at(-1)) ??
    first;
  return Array.from(`${first}${second}`.toUpperCase()).slice(0, 2).join("");
}

function deriveColor(name: string): T3ProjectIconColor {
  const seed = normalizeProjectName(name).toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % T3_PROJECT_ICON_COLORS.length;
  }
  return T3_PROJECT_ICON_COLORS[index] ?? "blue";
}

/**
 * The monogram T3 Code generates for a project with no icon or favicon, so a
 * project looks the same here as in T3's sidebar. Ported from T3 Code's
 * `deriveProjectIdentity` (apps/web/src/projectIdentity.ts).
 */
export function deriveT3ProjectIcon(name: string): Extract<T3ProjectIcon, { kind: "monogram" }> {
  return { kind: "monogram", text: deriveMonogram(name), color: deriveColor(name) };
}
