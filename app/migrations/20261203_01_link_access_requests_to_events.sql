ALTER TABLE ministry_access_requests
  ADD COLUMN IF NOT EXISTS source_event_id UUID NULL REFERENCES events(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ministry_access_requests_pending_event_idx
  ON ministry_access_requests (source_event_id)
  WHERE status = 'pending';
