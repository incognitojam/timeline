import { expect, test } from "bun:test";
import { parseRoute } from "./routes";

function tcx(tracks: string) {
  return new Response(`<TrainingCenterDatabase xmlns="urn:example"><Activities><Activity><Lap>
    ${tracks}</Lap></Activity></Activities></TrainingCenterDatabase>`);
}

function point(lat: string, lng: string) {
  return `<Trackpoint><Position><LatitudeDegrees>${lat}</LatitudeDegrees>
    <LongitudeDegrees>${lng}</LongitudeDegrees></Position></Trackpoint>`;
}

test("keeps tracks and gaps separate, including zero and negative coordinates", async () => {
  const segment = point("0", "-1") + point("1.5", "5.23E-4");
  const tracks = await parseRoute(tcx(`<Track>${segment}<Trackpoint/>${segment}</Track><Track>${segment}</Track>`));
  expect(tracks).toEqual(Array(3).fill([[-1, 0], [0.000523, 1.5]]));
});

test("invalid TCX, missing points and out of range coordinates never yield a partial route", async () => {
  const ok = point("0", "-1") + point("1.5", "0");
  for (const bad of [point("91", "10"), point("1", "181"), point("NaN", "2"), point("", "3"), "<Trackpoint><Position/></Trackpoint>", "<"]) {
    await expect(parseRoute(tcx(`<Track>${ok}${bad}</Track>`))).rejects.toThrow();
  }
  await expect(parseRoute(tcx("<Track/>"))).rejects.toThrow();
  await expect(parseRoute(new Response("<html/>"))).rejects.toThrow();
});
