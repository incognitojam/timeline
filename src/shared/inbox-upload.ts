export const BROWSER_UPLOAD_LIMIT = 128 * 1024 * 1024;

export function matchesInboxPattern(filename: string, pattern: string, caseSensitive = false): boolean {
  const glob = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${glob}$`, caseSensitive ? "" : "i").test(filename);
}
