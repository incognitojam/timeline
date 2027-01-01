import type { Database } from "../../db/sqlite";
import { mergedReactions, reactionChange, type ReactionSnapshot } from "./reactions";

interface Identity {
  timestamp: number | null;
  sender_lid_jid: string | null;
  sender_phone_jid: string | null;
}

// Same account, chat, direction and key. Only compare like forms of a sender:
// an unmapped LID and a phone number can still be the same person.
export function matchesMacMessage(stored: Identity, incoming: Identity, group: boolean) {
  if (stored.timestamp === null || incoming.timestamp === null || Math.abs(stored.timestamp - incoming.timestamp) > 3600000) return false;
  return !group || (["sender_lid_jid", "sender_phone_jid"] as const).every(key =>
    !stored[key] || !incoming[key] || stored[key] === incoming[key]);
}

export function saveVersion(db: Database, id: number, raw: string) {
  db.query("INSERT INTO event_versions (event_id, observed_at, raw_data) VALUES (?, ?, ?)").run(id, new Date().toISOString(), raw);
}

export function completeMacMessage(db: Database, account: string, event: {
  sourceId: string; type: string; timestamp: string; title: string;
}, people: string, raw: string, snapshot?: ReactionSnapshot) {
  const stored = db.query<{ id: number; raw_data: string }, [string, string, string]>(`
    SELECT id, raw_data FROM events WHERE source = 'whatsapp' AND source_id = ? AND source_account = ?
      AND type = ? AND raw_data->>'$.origin' = 'mac'
  `).get(event.sourceId, account, event.type);
  if (!stored) return false;
  const mac = JSON.parse(stored.raw_data);
  const phone = JSON.parse(raw);
  const next = {
    ...phone, text_data: mac.text_data, reactions: mac.reactions, mac_reactions_timestamp: mac.mac_reactions_timestamp,
    reactions_timestamp: mac.reactions_timestamp, ...reactionChange(mac, snapshot),
  };
  db.query("UPDATE events SET timestamp = ?, title = ?, people = ?, raw_data = ? WHERE id = ?")
    .run(event.timestamp, event.title, people, JSON.stringify(next), stored.id);
  return true;
}

// Keep the number's ID. Identity metadata comes from a backup when available,
// while edit and reaction histories independently determine the current values.
export function mergeLidCopy(db: Database, account: string, sourceId: string, from: number, resolved: string, people: string, title: string) {
  const target = db.query<{ id: number; raw_data: string; lid_raw: string; lid_newer: number }, [number, string, string]>(`
    SELECT e.id, e.raw_data, old.raw_data AS lid_raw,
      coalesce((SELECT max(observed_at) FROM event_versions WHERE event_id = old.id), '') >
      coalesce((SELECT max(observed_at) FROM event_versions WHERE event_id = e.id), '') AS lid_newer
    FROM events e JOIN events old ON old.id = ?
    WHERE e.source = 'whatsapp' AND e.source_account = ? AND e.source_id = ?
  `).get(from, account, sourceId);
  if (!target) throw new Error("Missing WhatsApp message during LID merge");
  const phone = JSON.parse(target.raw_data);
  const lid = JSON.parse(resolved);
  if (phone.origin !== "mac" && lid.origin !== "mac" && phone.timestamp !== lid.timestamp) return false;

  const promote = phone.origin === "mac" && lid.origin !== "mac";
  const next = { ...(promote ? lid : phone), ...mergedReactions(phone, lid) };
  if (phone.text_data !== lid.text_data) {
    next.text_data = target.lid_newer ? lid.text_data : phone.text_data;
    saveVersion(db, target.id, target.lid_newer ? target.raw_data : target.lid_raw);
  }
  db.query("UPDATE event_versions SET event_id = ? WHERE event_id = ?").run(target.id, from);
  db.query(`UPDATE events SET content = coalesce(?, content), raw_data = ?,
    title = coalesce(?, title), people = coalesce(?, people), timestamp = coalesce(?, timestamp),
    source_deleted_observed_at = coalesce(source_deleted_observed_at, (SELECT source_deleted_observed_at FROM events WHERE id = ?))
    WHERE id = ?`).run(next.text_data, JSON.stringify(next), promote ? title : null, promote ? people : null,
      promote ? new Date(lid.timestamp).toISOString() : null, from, target.id);
  return true;
}
