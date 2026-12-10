import { describe, expect, it } from "vitest";
import type { TimelineEvent } from "../../lib/types";
import { describePlay } from "./card";

function play(raw: object, overrides: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    id: 1, source: "jellyfin", source_id: "session/1", source_account: "server/viewer", type: "jellyfin:episode",
    timestamp: "2026-07-07T19:00:00.000Z", end_timestamp: null, duration_ms: 2_520_000,
    title: "Lantern Row - s01e02 - Low Water", content: null, latitude: null, longitude: null, location_name: null,
    people: null, tags: null, imported_at: "2026-07-07T23:00:00.000Z", import_batch: null, conversation_id: null,
    raw_data: JSON.stringify(raw),
    ...overrides,
  };
}

const session = { ItemId: "a".repeat(32), PlayDuration: "2520", DeviceName: "Example Screen" };
const item = {
  Name: "Low Water", SeriesName: "Lantern Row", ParentIndexNumber: 1, IndexNumber: 2, ProductionYear: 2022,
  RunTimeTicks: 27_000_000_000, Overview: "The tide goes out further than anyone remembers.",
};

describe("describePlay", () => {
  it("names the episode, its series and what is known about it", () => {
    expect(describePlay(play({ session, item }))).toEqual({
      eyebrow: "Episode",
      title: "Low Water",
      subtitle: "Lantern Row · S1 E2",
      facts: ["Watched 42m of 45m on Example Screen"],
      body: "The tide goes out further than anyone remembers.",
    });
  });

  it("shows the stored image when the play has one", () => {
    const artwork = { path: "jellyfin/artwork/server/item/primary-v1.webp", thumbhash: "aGFzaA==", width: 800, height: 450 };
    expect(describePlay(play({ session, item }), artwork).media).toEqual({
      src: "/api/media/jellyfin/artwork/server/item/primary-v1.webp",
      thumbhash: "aGFzaA==",
    });
    expect(describePlay(play({ session, item })).media).toBeUndefined();
  });

  it("marks a watch time cut to the runtime as a ceiling, gives a movie its year, and has no body without an overview", () => {
    const film = describePlay(
      play(
        { session: { ...session, PlayDuration: "9000" }, item: { Name: "Salt Road", ProductionYear: 2021, RunTimeTicks: 36_000_000_000, Overview: "" } },
        { type: "jellyfin:movie", duration_ms: 3_600_000, title: "Salt Road" },
      ),
    );
    expect(film).toMatchObject({ eyebrow: "Movie", title: "Salt Road", subtitle: undefined, body: undefined });
    expect(film.facts).toEqual(["Watched up to 1h of 1h on Example Screen", "2021"]);
  });

  it("falls back to the logged title when the item was gone before any sync saw it", () => {
    expect(describePlay(play({ session }))).toEqual({
      eyebrow: "Episode",
      title: "Lantern Row - s01e02 - Low Water",
      subtitle: undefined,
      facts: ["Watched 42m on Example Screen"],
      body: undefined,
    });
  });

  it("reads an activity-log play's item from its start or stop row", () => {
    const start = { ItemId: "a".repeat(32), item: null };
    const stop = { item: { Name: "Low Water", SeriesName: "Lantern Row", ParentIndexNumber: null, IndexNumber: null, RunTimeTicks: null } };
    expect(describePlay(play({ start, stop, estimatedElapsedMs: 2_520_000 }))).toMatchObject({
      title: "Low Water",
      subtitle: "Lantern Row",
      facts: ["Watched 42m"],
    });
    expect(describePlay(play({ start, stop: null, estimatedElapsedMs: null }, { type: "jellyfin:activity", duration_ms: null, title: "Viewer is playing Low Water" }))).toEqual({
      eyebrow: undefined,
      title: "Viewer is playing Low Water",
      subtitle: undefined,
      facts: [],
      body: undefined,
    });
  });
});
