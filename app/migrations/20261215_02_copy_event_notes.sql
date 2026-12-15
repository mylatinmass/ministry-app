INSERT INTO event_public_notes (event_id, notes)
SELECT id, to_jsonb(e)->>'public_notes' FROM events e
WHERE to_jsonb(e)->>'public_notes' IS NOT NULL
ON CONFLICT (event_id) DO NOTHING;
