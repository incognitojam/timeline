// In recording views a manual caller takes precedence over the imported identity.
// Keep the original event_people entries for visibility checks and undo.
export const recordingParticipants = `event_people ep
  LEFT JOIN identities i ON i.platform = substr(ep.person, 1, instr(ep.person, ':') - 1)
    AND i.platform_id = substr(ep.person, instr(ep.person, ':') + 1)
  JOIN contacts c ON c.id = CASE WHEN ep.person GLOB 'contact:*:recording'
    THEN CAST(substr(ep.person, 9) AS INTEGER) ELSE i.contact_id END
  WHERE ep.event_id = e.id AND c.is_self = 0 AND c.hidden = 0
    AND (e.source != 'call-recordings' OR ep.person GLOB 'contact:*:recording' OR NOT EXISTS (
      SELECT 1 FROM event_people override WHERE override.event_id = e.id AND override.person GLOB 'contact:*:recording'
    ))`;
