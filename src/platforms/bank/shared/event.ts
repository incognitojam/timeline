/** Amounts are whole ten-thousandths, so sums and comparisons are exact. */
export const UNITS = 10_000;

/**
 * Whether a bank event's statement gave its date and no time. Its timestamp is
 * then midnight only so that it sorts into its day, and isn't a time to show.
 */
export function isDateOnly(event: { source: string; raw_data: string | null }): boolean {
  if (event.source !== "bank" || !event.raw_data) return false;
  try {
    const raw = JSON.parse(event.raw_data) as { transaction?: { time?: unknown } };
    return raw.transaction?.time === null;
  } catch {
    return false;
  }
}
