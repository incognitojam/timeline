export const MAX_CORRECTION_LENGTH = 200;

export type TranscriptCorrection =
  | { find: string; replace: string; matches: number[] }
  | { undo: true };

export function validCorrectionText(text: unknown): text is string {
  return typeof text === "string" && text.length > 0 && text.length <= MAX_CORRECTION_LENGTH
    && text.trim() === text && text.replace(/\s+/gu, " ") === text && !/[\p{Cc}\p{Cs}]/u.test(text);
}

/** Match numbers follow reading order. Offsets use the same UTF-16 units as DOM selections. */
export function transcriptMatches(turns: readonly { text: string }[], find: string) {
  const matches: { turn: number; start: number; end: number }[] = [];
  if (!validCorrectionText(find)) return matches;
  const startsWord = /^[\p{L}\p{M}\p{N}_]/u;
  const endsWord = /[\p{L}\p{M}\p{N}_]$/u;
  const left = startsWord.test(find);
  const right = endsWord.test(find);
  turns.forEach(({ text }, turn) => {
    for (let start = text.indexOf(find); start !== -1;) {
      const end = start + find.length;
      const partial = (left && endsWord.test(text.slice(Math.max(0, start - 2), start)))
        || (right && startsWord.test(text.slice(end, end + 2)));
      if (!partial) matches.push({ turn, start, end });
      start = text.indexOf(find, partial ? start + 1 : end);
    }
  });
  return matches;
}
