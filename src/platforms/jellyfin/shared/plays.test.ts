import { expect, test } from "bun:test";
import { totalQualifier } from "./plays";

const play = (duration_ms: number | null, open?: number) => ({
  source: "jellyfin",
  timestamp: "2026-11-20T19:00:00.000Z",
  duration_ms,
  raw_data: JSON.stringify({ session: { ItemId: "a", PlayDuration: String((open ?? duration_ms ?? 0) / 1000) } }),
});

test("a total is a ceiling when a play was capped, and says nothing when a play has no length", () => {
  expect(totalQualifier([play(600_000), play(300_000)])).toBe("");
  expect(totalQualifier([play(1_200_000, 3_000_000), play(300_000)])).toBe("up to ");
  expect(totalQualifier([play(1_200_000, 3_000_000), play(null)])).toBeNull();
  expect(totalQualifier([{ source: "spotify", timestamp: null, duration_ms: null }])).toBe("");
});
