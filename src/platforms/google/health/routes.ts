import type { Database } from "bun:sqlite";
import { SaxesParser } from "saxes";
import { getSyncState, setSyncState } from "../../../db/app-state";
import type { WorkoutRoute } from "./shared/exercise";

// Keep separate TCX tracks and gaps in reception separate on the map.
export async function parseRoute(response: Response): Promise<WorkoutRoute> {
  const route: WorkoutRoute = [];
  const xml = new SaxesParser({ xmlns: true });
  const path: string[] = [];
  let line: WorkoutRoute[number] = [];
  let lat: number | undefined;
  let lon: number | undefined;
  let text = "";
  let points = 0;
  let track = false;
  let position = false;
  function finish() {
    if (line.length > 1) route.push(line);
    line = [];
  }
  function coordinate(max: number) {
    const value = Number(text);
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.trim()) || !Number.isFinite(value) || Math.abs(value) > max) throw new Error("Invalid position");
    return value;
  }
  xml.on("doctype", () => { throw new Error("Unexpected DTD"); });
  xml.on("opentag", ({ local }) => {
    path.push(local);
    if (path.length > 64 || path[0] !== "TrainingCenterDatabase") throw new Error("Invalid TCX");
    if (local === "Track" && path.at(-2) === "Lap") track = true;
    if (local === "Trackpoint") {
      position = false;
      lat = lon = undefined;
    }
    if (local === "Position" && path.at(-2) === "Trackpoint") position = true;
    text = "";
  });
  xml.on("text", chunk => { text += chunk; });
  xml.on("closetag", ({ local }) => {
    if (track && path.at(-2) === "Position" && path.at(-3) === "Trackpoint") {
      if (local === "LatitudeDegrees") lat = coordinate(90);
      if (local === "LongitudeDegrees") lon = coordinate(180);
    }
    if (track && local === "Trackpoint") {
      if (lat === undefined || lon === undefined) {
        if (position) throw new Error("Incomplete position");
        finish();
      } else {
        if (++points > 150_000) throw new Error("Too many positions");
        line.push([lon, lat]);
      }
    }
    if (local === "Track") {
      finish();
      track = false;
    }
    path.pop();
    text = "";
  });

  if (!response.body) throw new Error("Missing TCX");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  for await (const chunk of response.body) {
    if ((bytes += chunk.length) > 64 * 1024 * 1024) throw new Error("Oversized TCX");
    xml.write(decoder.decode(chunk, { stream: true }));
  }
  xml.write(decoder.decode()).close();
  if (!route.length) throw new Error("No route");
  return route;
}

export function routeRevision(raw: string) {
  return new Bun.CryptoHasher("sha256").update(raw).digest("hex");
}

function retainRetryAfter(state: Database, key: string, response: Response) {
  const retry = response.headers.get("retry-after");
  if (!retry) return;
  const next = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
  if (Number.isFinite(next) && next > Date.now()) setSyncState(state, key, next);
}

export async function syncRoutes(db: Database, state: Database, account: string, download: (id: string) => Promise<Response>) {
  const throttle = "google-health:route-retry:" + account;
  const until = getSyncState<number>(state, throttle);
  if (until && until > Date.now()) return { saved: 0, failed: 0 };
  const workouts = db.query<{ source_id: string; raw_data: string }, [string]>(`
    SELECT source_id, raw_data FROM events
    WHERE source = 'google-health' AND type = 'exercise' AND source_account = ?
      AND source_id IS NOT NULL AND source_deleted_observed_at IS NULL AND json_valid(raw_data)
      AND json_type(raw_data, '$.exercise.exerciseMetadata.hasGps') = 'true'
    ORDER BY timestamp DESC
  `).all(account);
  const cached = state.query<{ revision: string; ready: number; attempted_at: number }, [string, string]>(
    "SELECT revision, tracks IS NOT NULL AS ready, attempted_at FROM google_health_routes WHERE account = ? AND source_id = ?",
  );
  const pending = workouts.flatMap(workout => {
    const revision = routeRevision(workout.raw_data);
    const prior = cached.get(account, workout.source_id);
    const same = prior?.revision === revision;
    if (same && (prior.ready || prior.attempted_at > Date.now() - 86_400_000)) return [];
    return [{ source: workout.source_id, revision, attempted: same ? prior.attempted_at : 0 }];
  });
  // Never let a handful of unavailable exports starve older workouts.
  pending.sort((a, b) => a.attempted - b.attempted);
  const store = state.prepare(`INSERT INTO google_health_routes(account, source_id, revision, tracks, attempted_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(account, source_id) DO UPDATE SET
    revision = excluded.revision, tracks = excluded.tracks, attempted_at = excluded.attempted_at`);
  let saved = 0;
  let failed = 0;
  for (const { source, revision } of pending.slice(0, 10)) {
    const id = /^exercise:([A-Za-z0-9_-]+)$/.exec(source)?.[1];
    let tracks: WorkoutRoute | null = null;
    if (id) {
      // Transport errors can contain workout IDs. Stop here and leave the cache untouched.
      const response = await download(id).catch(() => null);
      if (!response) {
        failed++;
        break;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status !== 404) {
          retainRetryAfter(state, throttle, response);
          console.warn(`[google-health] Route export stopped (HTTP ${response.status})`);
          failed++;
          break;
        }
      } else {
        try {
          tracks = await parseRoute(response);
        } catch (error) {
          if (error instanceof TypeError || error instanceof DOMException) {
            failed++;
            break;
          }
          // Only store a miss. XML diagnostics may include private locations.
        }
      }
    }
    store.run(account, source, revision, tracks && JSON.stringify(tracks), Date.now());
    if (tracks) saved++;
    else failed++;
  }
  if (failed) console.warn(`[google-health] ${failed} workout route exports failed`);
  return { saved, failed };
}
