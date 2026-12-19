import { expect, it } from "vitest";
import { journeyBounds } from "./journeys";
import { projectRoute } from "./projectRoute";

it("fits journeys and pins on either side of the date line without zooming out to the whole world", () => {
  const walk = { id: 1, source: "google-health", kind: "workout", route: projectRoute([[[179.75, 3], [-179.75, 2]]]) } as const;
  const drive = { id: 2, source: "comma", kind: "drive", route: projectRoute([[[-179.5, 1], [-179.25, 2]]]) } as const;
  const pin = {
    id: 3, source: "google-location", type: "location:visit", title: "Park", location_name: null,
    timestamp: "2026-02-01T09:00:00Z", latitude: 4, longitude: -179,
  };
  expect(journeyBounds([walk, drive], [pin])).toEqual([179.75, 1, 181, 4]);
  expect(journeyBounds([drive, walk], [pin])).toEqual([-180.25, 1, -179, 4]);
  expect(journeyBounds([walk], [])).toEqual([179.75, 2, 180.25, 3]);
  expect(journeyBounds([], [pin])).toEqual([-179, 4, -179, 4]);
  expect(journeyBounds([], [])).toBeUndefined();
});
