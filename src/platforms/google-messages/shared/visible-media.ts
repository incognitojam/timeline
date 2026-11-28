// The first import preserves the original media list. With one part, a later
// stored media ID can be matched unambiguously to its positional thumbnail.
export const visibleMessageAttachment = `NOT (
  a.source = 'google-messages' AND a.source_id = 'part:0'
  AND EXISTS (
    SELECT 1 FROM events original
    WHERE original.id = a.event_id
      AND json_array_length(original.raw_data, '$.media') = 1
      AND json_extract(original.raw_data, '$.media[0].status') IN ('thumbnail', 'unavailable')
  )
  AND EXISTS (
    SELECT 1 FROM attachments stored_copy
    WHERE stored_copy.event_id = a.event_id AND stored_copy.source = a.source
      AND stored_copy.source_id <> a.source_id AND stored_copy.status = 'stored'
      AND stored_copy.storage_path IS NOT NULL AND stored_copy.mime_type IS a.mime_type
      AND (stored_copy.original_uri IS NULL OR stored_copy.original_uri LIKE 'google-messages:stored/%')
  )
)`;
