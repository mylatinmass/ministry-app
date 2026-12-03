CREATE TABLE IF NOT EXISTS ministry_access_links (
  code VARCHAR(90) PRIMARY KEY,
  ministry_id UUID NOT NULL REFERENCES ministries(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ministry_access_links_current_ministry_key
  ON ministry_access_links (ministry_id)
  WHERE retired_at IS NULL;

INSERT INTO ministry_access_links (code, ministry_id)
SELECT CASE WHEN lower(slug) ~ '^[a-z0-9][a-z0-9-]{0,89}$' THEN lower(slug)
            ELSE 'ministry-' || CAST(id AS VARCHAR) END, id
FROM ministries
ON CONFLICT DO NOTHING;

ALTER TABLE ministry_access_requests
  ADD COLUMN IF NOT EXISTS source_ministry_id UUID NULL REFERENCES ministries(id);

DROP INDEX IF EXISTS ministry_access_requests_pending_email_key;

CREATE UNIQUE INDEX IF NOT EXISTS ministry_access_requests_pending_general_email_key
  ON ministry_access_requests (lower(email))
  WHERE status = 'pending' AND source_ministry_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ministry_access_requests_pending_ministry_email_key
  ON ministry_access_requests (source_ministry_id, lower(email))
  WHERE status = 'pending' AND source_ministry_id IS NOT NULL;
