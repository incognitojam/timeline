export const importedCategories = ["conversations", "projects", "memories"];

export function canonicalPart(name: string): string | undefined {
  const match = /^([a-z_]+)-(\d{3})(?: \(\d+\))?\.zip$/.exec(name);
  if (match && importedCategories.includes(match[1])) return `${match[1]}-${match[2]}.zip`;
}

/** A batch always starts at part 000 for each included category. */
export function completeParts(names: string[]): boolean {
  if (!names.length) return false;
  const parts = new Set(names);
  return parts.size === names.length && names.every(name => {
    if (canonicalPart(name) !== name) return false;
    const [category, index] = name.split("-");
    const part = Number.parseInt(index, 10);
    return part === 0 || parts.has(`${category}-${String(part - 1).padStart(3, "0")}.zip`);
  });
}

export function canImportClaudeBatch(source: { parser: string; type: string; account?: string | null } | undefined) {
  return source?.parser === "claude" && source.type === "local" && !!source.account?.trim();
}
