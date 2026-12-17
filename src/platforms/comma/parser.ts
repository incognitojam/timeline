import type { Database } from "bun:sqlite";
import { z } from "zod";

export const DAY = 86_400_000;
export const routeNamePattern = /^[a-zA-Z0-9]{16}\|[a-zA-Z0-9_-]+$/;

export function driveRevision(start: string, end: string) {
  return `${start}|${end}`;
}

// Connect's routes_segments response also carries locations and signed URLs.
// The event table only gets the route summary and opaque hashes.
const millis = z.number().nonnegative();
const route = z.object({
  fullname: z.string().regex(routeNamePattern),
  dongle_id: z.string().optional(),
  start_time_utc_millis: millis.nullish(),
  end_time_utc_millis: millis.nullish(),
  segment_start_times: z.unknown().optional(),
  segment_end_times: z.unknown().optional(),
  distance: z.number().nonnegative().nullish(),
  length: z.number().nonnegative().nullish(),
  url: z.unknown().optional(),
  maxqlog: z.unknown().optional(),
  start_lat: z.unknown().optional(),
  start_lng: z.unknown().optional(),
  end_lat: z.unknown().optional(),
  end_lng: z.unknown().optional(),
});

export type DriveRoute = { account: string; id: string; revision: string; end: number; duration: number; row: z.infer<typeof route> };

export class CommaError extends Error {}

export function retryUntil(response: Response) {
  const retry = response.headers.get("retry-after")?.trim() ?? "";
  const now = Date.now();
  const until = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  return Number.isFinite(until) && until > now ? Math.min(now + DAY, until) : now + 60_000;
}

function digest(value: string) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function segmentTime(times: unknown, index: number) {
  return Array.isArray(times) ? millis.safeParse(times.at(index)).data : undefined;
}

function driveTimes(row: z.infer<typeof route>) {
  const routeStart = row.start_time_utc_millis;
  const routeEnd = row.end_time_utc_millis;
  const start = segmentTime(row.segment_start_times, 0) ?? routeStart;
  const end = segmentTime(row.segment_end_times, -1) ?? routeEnd;
  if (start == null || end == null) return;
  // Match Connect's clock correction when only the start times disagree.
  if (routeStart && routeEnd && Math.abs(routeStart - start) > DAY && Math.abs(routeEnd - end) < 10_000) {
    return { start: Math.round(routeStart), end: Math.round(routeEnd) };
  }
  return { start: Math.round(start), end: Math.round(end) };
}

type Drive = { start: number; end: number; miles: number | null; row: z.infer<typeof route>; conflict?: boolean };

// Rank duplicates within this response only. A later sync can correct either endpoint.
function combine(prior: Drive, next: Drive): Drive {
  if (prior.end !== next.end) return prior.end > next.end ? prior : next;
  if (prior.start !== next.start) return prior.start < next.start ? prior : next;
  if (prior.miles === null) return next;
  if (next.miles !== null && next.miles !== prior.miles) return { ...prior, conflict: true };
  return prior;
}

function driveSummaries(device: string, data: unknown, from: number, to: number) {
  const parsed = z.array(route).safeParse(data);
  if (!parsed.success) throw new CommaError("Invalid comma.ai drive response");
  const drives = new Map<string, Drive>();
  let incomplete = 0;
  for (const row of parsed.data) {
    if (!row.fullname.startsWith(device + "|") || (row.dongle_id !== undefined && row.dongle_id !== device)) {
      throw new CommaError("Unexpected comma.ai device");
    }
    const times = driveTimes(row);
    if (!times || times.end <= times.start || times.end > to || times.start < from - DAY) {
      incomplete++;
      continue;
    }
    if (times.end < from) continue;
    const next = { ...times, miles: row.distance ?? row.length ?? null, row };
    const prior = drives.get(row.fullname);
    drives.set(row.fullname, prior ? combine(prior, next) : next);
  }

  return { drives, incomplete };
}

export function importDrives(db: Database, device: string, data: unknown, from: number, to: number) {
  const { drives, incomplete } = driveSummaries(device, data, from, to);
  const account = digest(device);
  const previous = db.query<{ timestamp: string; end_timestamp: string; miles: number | null }, [string, string]>(
    "SELECT timestamp,end_timestamp,raw_data ->> '$.miles' AS miles FROM events WHERE source='comma' AND source_account=? AND source_id=?",
  );
  const save = db.prepare(`INSERT INTO events(source,source_account,source_id,type,timestamp,end_timestamp,duration_ms,title,raw_data)
    VALUES ('comma',?,?,'drive',?,?,?,?,?)
    ON CONFLICT(source,source_id,source_account) DO UPDATE SET timestamp=excluded.timestamp,
      end_timestamp=excluded.end_timestamp, duration_ms=excluded.duration_ms, title=excluded.title, raw_data=excluded.raw_data`);
  return db.transaction(() => {
    let eventsAdded = 0;
    let eventsUpdated = 0;
    let conflicts = 0;
    const routes: DriveRoute[] = [];
    for (const [name, drive] of drives) {
      if (drive.conflict) {
        conflicts++;
        continue;
      }
      const { start, end } = drive;
      const id = digest(name);
      const old = previous.get(account, id);
      const miles = drive.miles ?? old?.miles ?? null;
      const timestamp = new Date(start).toISOString();
      const until = new Date(end).toISOString();
      routes.push({ account, id, revision: driveRevision(timestamp, until), end, duration: end - start, row: drive.row });
      if (old && old.timestamp === timestamp && old.end_timestamp === until && old.miles === miles) continue;
      const title = miles === null ? "Distance unavailable" : `${miles.toFixed(1)} mi`;
      save.run(account, id, timestamp, until, end - start, title, JSON.stringify({ miles }));
      if (old) eventsUpdated++;
      else eventsAdded++;
    }
    return { eventsAdded, eventsUpdated, incomplete, conflicts, routes };
  })();
}
