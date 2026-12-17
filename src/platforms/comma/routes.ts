import type { Database } from "bun:sqlite";
import { getSyncState, setSyncState } from "../../db/app-state";
import { DAY, type DriveRoute, retryUntil } from "./parser";

type Point = [number, number];
type Tracks = Point[][];
const retryKey = "comma:asset-retry";
const retryMs = 6 * 60 * 60_000;
const maxRequests = 90;

function point(lng: unknown, lat: unknown): Point | null {
  return typeof lng === "number" && Math.abs(lng) <= 180 && typeof lat === "number" && Math.abs(lat) <= 90 && (lng || lat)
    ? [lng, lat] : null;
}

// The asset URL is short-lived. Keep it in memory and never forward account credentials.
function assetUrl(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 8192) return;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.hash || url.protocol !== "https:" || url.port) return;
  if (url.hostname !== "chffrprivate.blob.core.windows.net" && url.hostname !== "chffrprivate.azureedge.net") return;
  return url;
}

// A segment covers about a minute at 1 Hz. Leave gaps between independent segments,
// across invalid points and on discontinuities in the GPS clock.
type Segment = { tracks: Tracks; start?: Point; end?: Point; pendingUpload?: boolean };

async function readSegment(response: Response, duration: number): Promise<Segment> {
  if (!response.body) return { tracks: [] };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    if ((bytes += chunk.length) > 64 * 1024) return { tracks: [] };
    text += decoder.decode(chunk, { stream: true });
  }
  return parseSegment(JSON.parse(text + decoder.decode()), duration);
}

function parseSegment(rows: unknown, duration: number): Segment {
  if (!Array.isArray(rows) || rows.length > 180) return { tracks: [] };
  const tracks: Tracks = [];
  let line: Point[] = [];
  let first = Infinity;
  let last = -Infinity;
  let final = -Infinity;
  for (const row of rows) {
    const p = point(row?.lng, row?.lat);
    const t = row?.t;
    if (!p || !Number.isFinite(t) || t <= last || t - last > 5) line = [];
    if (!p || !Number.isFinite(t)) continue;
    line.push(p);
    if (line.length === 2) {
      if (!tracks.length) first = last;
      tracks.push(line);
    }
    if (line.length >= 2) final = t;
    last = t;
  }
  // Connect's timestamps are seconds since the drive began. Don't label an
  // endpoint from the middle of an incomplete upload.
  return {
    tracks,
    start: Math.abs(first) <= 10 ? tracks[0][0] : undefined,
    end: Math.abs(duration / 1000 - final) <= 10 ? tracks.at(-1)?.at(-1) : undefined,
  };
}

type Pending = DriveRoute & { url: URL; last: number; counts: number[]; retryAt: number; retryRound?: number };

function segmentIndex(index: unknown): index is number {
  return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 1440;
}

function prepare(db: Database, device: string, routes: DriveRoute[]) {
  const previous = db.query<{ revision: string; segment_counts: string; retry_at: number }, [string, string]>(
    "SELECT revision, segment_counts, retry_at FROM comma_drive_routes WHERE account=? AND source_id=?",
  );
  const extend = db.prepare(`UPDATE comma_drive_routes SET revision=?, start_lng=coalesce(?,start_lng),
    start_lat=coalesce(?,start_lat), end_lng=?, end_lat=? WHERE account=? AND source_id=?`);
  const create = db.prepare(`INSERT OR REPLACE INTO comma_drive_routes
    (account,source_id,revision,device,log_id,start_lng,start_lat,end_lng,end_lat) VALUES (?,?,?,?,?,?,?,?,?)`);
  const enrich = db.prepare(`UPDATE comma_drive_routes SET start_lng=coalesce(?1,start_lng), start_lat=coalesce(?2,start_lat),
    end_lng=coalesce(?3,end_lng), end_lat=coalesce(?4,end_lat) WHERE account=?5 AND source_id=?6
    AND ((?1 IS NOT NULL AND (start_lng IS NOT ?1 OR start_lat IS NOT ?2))
      OR (?3 IS NOT NULL AND (end_lng IS NOT ?3 OR end_lat IS NOT ?4)))`);
  return db.transaction(() => {
    const pending: Pending[] = [];
    for (const drive of routes) {
      const { account, id, revision, row } = drive;
      const start = point(row.start_lng, row.start_lat);
      const end = point(row.end_lng, row.end_lat);
      const coords = [...(start ?? [null, null]), ...(end ?? [null, null])];
      let cached = previous.get(account, id);
      // Keep uploaded minutes of a growing drive. ISO timestamps sort chronologically.
      if (cached && cached.revision !== revision) {
        const [oldStart] = cached.revision.split("|");
        if (revision.startsWith(oldStart + "|") && revision > cached.revision) {
          extend.run(revision, ...coords, account, id);
        } else {
          cached = null;
        }
      } else if (cached && (start || end)) {
        enrich.run(...coords, account, id);
      }
      if (!cached) create.run(account, id, revision, device, row.fullname.slice(device.length + 1), ...coords);
      const url = assetUrl(row.url);
      const last = row.maxqlog;
      if (!url || !segmentIndex(last)) continue;
      // Positive counts index the lines in tracks. A miss starts at zero and
      // decrements on each retry so missing early minutes can't starve later ones.
      const counts: number[] = cached ? JSON.parse(cached.segment_counts) : [];
      const retryAt = cached?.retry_at ?? 0;
      if (counts.length <= last) {
        pending.push({ ...drive, url, last, counts, retryAt });
      } else if (retryAt <= Date.now()) {
        const retryRound = Math.max(...counts.slice(0, last + 1).filter(n => n <= 0));
        if (Number.isFinite(retryRound)) pending.push({ ...drive, url, last, counts, retryAt, retryRound });
      }
    }
    return pending.sort((a, b) => a.retryAt - b.retryAt || b.end - a.end);
  })();
}

type Batch = {
  signal: AbortSignal;
  stats: { requested: number; saved: number; missing: number };
  failures: number;
  cooldown?: number;
};

function finished(batch: Batch) {
  return batch.cooldown || batch.signal.aborted || batch.stats.requested >= maxRequests || batch.failures >= 3;
}

async function download(url: URL, duration: number, batch: Batch): Promise<Segment | null> {
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch(url.href, {
    redirect: "error", credentials: "omit", signal: AbortSignal.any([batch.signal, timeout]),
  }).catch(() => null);
  if (!response) return null;
  if (response.ok) return readSegment(response, duration).catch(() => timeout.aborted ? null : { tracks: [] });
  await response.body?.cancel().catch(() => {});
  if (response.status === 404) return { tracks: [], pendingUpload: true };
  if (response.status === 429 || (response.status === 503 && response.headers.has("retry-after"))) {
    batch.cooldown = retryUntil(response);
  }
  return null;
}

function saveProgress(db: Database, drive: Pending, lines: Tracks, retry: number, start?: Point, end?: Point) {
  db.query(`UPDATE comma_drive_routes SET tracks=?, segment_counts=?, retry_at=?,
      start_lng=coalesce(start_lng,?), start_lat=coalesce(start_lat,?),
      end_lng=coalesce(?,end_lng), end_lat=coalesce(?,end_lat)
      WHERE account=? AND source_id=? AND revision=?`).run(
    lines.length ? JSON.stringify(lines) : null, JSON.stringify(drive.counts), retry,
    ...(start ?? [null, null]), ...(end ?? [null, null]), drive.account, drive.id, drive.revision,
  );
}

function retryDelay(segment: Segment | null, end: number) {
  return segment?.pendingUpload && Date.now() - end < DAY ? 15 * 60_000 : retryMs;
}

async function fillDrive(db: Database, drive: Pending, batch: Batch, limit: number) {
  const { url, last, counts, retryAt, account, id, revision, duration, row } = drive;
  const prior = db.query<{ tracks: string | null }, [string, string, string]>(
    "SELECT tracks FROM comma_drive_routes WHERE account=? AND source_id=? AND revision=?",
  ).get(account, id, revision);
  if (!prior) return;
  const lines: Tracks = prior.tracks ? JSON.parse(prior.tracks) : [];
  const base = url.pathname.replace(/\/$/, "");
  let offset = 0;
  let retry = retryAt;
  let start: Point | undefined;
  let end: Point | undefined;
  let changed = false;
  for (let i = 0; i <= last && !finished(batch) && limit > 0; i++) {
    if (counts[i] !== drive.retryRound) {
      offset += Math.max(0, counts[i]);
      continue;
    }
    url.pathname = `${base}/${i}/coords.json`;
    limit--;
    batch.stats.requested++;
    const segment = await download(url, duration, batch);
    if (batch.signal.aborted) break;
    changed = true;
    if (!segment?.tracks.length) {
      counts[i] = (drive.retryRound ?? 1) - 1;
      retry = batch.cooldown ?? Date.now() + retryDelay(segment, drive.end);
      batch.stats.missing++;
      // Move on to another drive if this URL is unusable. A missing file
      // alone doesn't rule out the rest of the segments on this drive.
      if (!segment) {
        batch.failures++;
        break;
      }
      continue;
    }
    counts[i] = segment.tracks.length;
    lines.splice(offset, 0, ...segment.tracks);
    offset += segment.tracks.length;
    batch.stats.saved++;
    if (i === 0) start = segment.start;
    if (i === last && !point(row.end_lng, row.end_lat)) end = segment.end;
  }
  if (changed) saveProgress(db, drive, lines, retry, start, end);
}

export async function syncDriveRoutes(db: Database, device: string, routes: DriveRoute[], signal: AbortSignal) {
  const pending = prepare(db, device, routes);
  const stats = { requested: 0, saved: 0, missing: 0 };
  if (!pending.length || (getSyncState<number>(db, retryKey) ?? 0) > Date.now()) return stats;
  const batch: Batch = { signal, stats, failures: 0 };
  for (const [index, drive] of pending.entries()) {
    if (finished(batch)) break;
    // Reserve some room for other drives on a busy day.
    await fillDrive(db, drive, batch, index === pending.length - 1 ? maxRequests : 30);
  }
  if (batch.cooldown) setSyncState(db, retryKey, batch.cooldown);
  return stats;
}
