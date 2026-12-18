import { recordingParticipants } from "../db/recording-contacts";
import { Hono } from "hono";
import { z } from "zod";
import { createCursor, hiddenEventExclusionClause, parseCursor } from "../db/events";
import type { QueryExecutor } from "../db/pool";
import { parseRecordingId, type RecordingSummary, type RecordingsPage } from "../shared/recordings";

const PAGE = 40;
const sources = ["call-recordings", "pixel-recorder"] as const;
const filters = z.object({
  source: z.enum(sources).optional(),
  status: z.enum(["transcribed", "missing"]).optional(),
  q: z.string().trim().max(200).optional(),
});
const transcribed = "(e.content IS NOT NULL AND e.content != '')";

type Row = Omit<RecordingSummary, "contacts" | "transcribing" | "transcribed" | "playable"> & {
  contacts: string;
  transcribed: number;
  transcribing: number;
  playable: number;
};

export function recordingsRoutes(db: QueryExecutor) {
  return new Hono().get("/api/recordings", async c => {
    const parsed = filters.safeParse(c.req.query());
    const id = parseRecordingId(c.req.queries("id"));
    if (!parsed.success || id === null) return c.json({ error: "Invalid recording filters" }, 400);
    const { source, status, q } = parsed.data;
    const selected = source ? [source] : sources;
    const after = c.req.query("cursor");
    const cursor = after && parseCursor(after);
    if (after !== undefined && !cursor) return c.json({ error: "Invalid cursor" }, 400);

    // Merge the two source/time indexes before reading metadata. Pixel raw data
    // can contain every word of the recording.
    const select = `SELECT e.id, e.timestamp FROM events e
      WHERE e.source = ? AND e.source_deleted_observed_at IS NULL AND e.timestamp IS NOT NULL
        ${id ? "AND e.id = ?" : ""}
        ${cursor ? "AND (e.timestamp, e.id) < (?, ?)" : ""}
        AND ${hiddenEventExclusionClause("e")}
        ${status ? `AND ${transcribed} = ${status === "transcribed" ? 1 : 0}` : ""}
        ${q ? `AND (instr(lower(e.title), lower(?)) OR instr(lower(e.content), lower(?))
          OR EXISTS (SELECT 1 FROM ${recordingParticipants} AND instr(lower(c.display_name), lower(?))))` : ""}`;
    const bounds = cursor ? [cursor.timestamp, cursor.id] : [];
    const rows = await db.query<Row>(`WITH page AS MATERIALIZED (
      ${selected.map(() => select).join(" UNION ALL ")} ORDER BY timestamp DESC, id DESC LIMIT ?
    )
    SELECT e.id, e.source, e.timestamp, e.duration_ms, e.people,
      EXISTS (SELECT 1 FROM call_transcripts WHERE event_id = e.id AND status = 'sending' AND is_current = 1) transcribing,
      CASE WHEN e.source = 'pixel-recorder' THEN substr(e.content, 1, 90) ELSE e.title END title,
      ${transcribed} AS transcribed,
      CASE WHEN e.source = 'call-recordings' THEN e.raw_data ->> '$.app' END app,
      CASE WHEN e.source = 'pixel-recorder' THEN 1 ELSE e.raw_data ->> '$.playable' END playable,
      CASE WHEN e.source = 'call-recordings' THEN e.raw_data ->> '$.unplayable_reason' END unplayable,
      (SELECT json_group_array(DISTINCT json_object('id', c.id, 'name', c.display_name))
        FROM ${recordingParticipants}) contacts
    FROM page JOIN events e ON e.id = page.id ORDER BY page.timestamp DESC, page.id DESC`,
      ...selected.flatMap(source => [source, ...(id ? [id] : []), ...bounds, ...(q ? [q, q, q] : [])]), PAGE + 1);
    const last = rows[PAGE - 1];
    c.header("Cache-Control", "private, no-store");
    return c.json({
      recordings: rows.slice(0, PAGE).map(row => ({
        ...row, contacts: JSON.parse(row.contacts), transcribed: !!row.transcribed, transcribing: !!row.transcribing, playable: !!row.playable,
      })),
      nextCursor: rows.length > PAGE && last ? createCursor(last, { allowNullTimestamp: true }) : null,
    } satisfies RecordingsPage);
  });
}
