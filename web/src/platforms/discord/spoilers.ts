export interface SpoilerPart {
  spoiler: boolean;
  text: string;
}

// The first that matches, reading left to right: an escaped character, a code
// block or inline code, where bars are literal; a spoiler, up to the nearest
// closing bars; or bars with none after them to close at.
const TOKEN_RE =
  /\\[^0-9A-Za-z\s]|```[\s\S]+?```|(`+)[\s\S]*?[^`]\1(?!`)|`+|(?<spoiler>\|\|[\s\S]+?\|\|)|(?<spare>\|\|)/g;

/**
 * Split message text into its `||spoilers||`, without their bars, and the text around them.
 *
 * Discord pairs bars within each quote, list item, link and so on. We don't
 * parse those, so with spare bars we can't tell which ones the author paired:
 * hide everything from the first spoiler to the last of them.
 */
export function splitDiscordSpoilers(content: string): SpoilerPart[] {
  let spoilers: { start: number; end: number }[] = [];
  for (const match of content.matchAll(TOKEN_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    if (match.groups?.spoiler) spoilers.push({ start, end });
    else if (match.groups?.spare && spoilers.length > 0) spoilers = [{ start: spoilers[0].start, end }];
  }

  const parts: SpoilerPart[] = [];
  let cursor = 0;
  for (const { start, end } of spoilers) {
    if (start > cursor) parts.push({ spoiler: false, text: content.slice(cursor, start) });
    parts.push({ spoiler: true, text: content.slice(start + 2, end - 2) });
    cursor = end;
  }
  if (cursor < content.length) parts.push({ spoiler: false, text: content.slice(cursor) });
  return parts;
}
