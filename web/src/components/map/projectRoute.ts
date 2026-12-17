/** Fit GPS tracks to a 400 × 204 outline, retaining their separate segments. */
export function projectRoute(lines: [longitude: number, latitude: number][][]) {
  const first = lines[0][0];
  let west = first[0], east = west, south = first[1], north = south;
  // Unwrap longitudes so a route across the date line stays local.
  const tracks = lines.map(line => line.map(([lng, lat]) => {
    const x = lng - 360 * Math.round((lng - first[0]) / 360);
    west = Math.min(west, x);
    east = Math.max(east, x);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
    return [x, lat];
  }));
  const aspect = Math.cos((north + south) * Math.PI / 360);
  const scale = Math.min(360 / ((east - west) * aspect), 164 / (north - south), 1e8);
  const project = ([x, y]: number[]) => [
    200 + (x - (west + east) / 2) * aspect * scale,
    102 - (y - (north + south) / 2) * scale,
  ].map(value => +value.toFixed(2));
  const path = tracks.map(line => "M" + line.map(project).join("L")).join("");
  const [x, y] = project(first);
  const last = tracks[tracks.length - 1];
  const [endX, endY] = project(last[last.length - 1]);

  return { first, last, tracks, west, south, east, north, path, x, y, endX, endY };
}
