-- Each visitor gets a separate response. Retiring the parent link invalidates unused responses.
CREATE TABLE IF NOT EXISTS ministry_link_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(90) NOT NULL REFERENCES ministry_access_links(code),
  email TEXT NOT NULL,
  invited_user_id UUID REFERENCES ministry_accounts(id),
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','expired','revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ministry_link_responses_recent ON ministry_link_responses (code, created_at);
GRANT SELECT, INSERT, UPDATE ON TABLE ministry_link_responses TO ministry_app;
