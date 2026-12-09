CREATE TABLE IF NOT EXISTS ministry_ai_connections (
  user_id UUID PRIMARY KEY REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  credentials STRING NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ministry_ai_draft_saves (
  proposal_id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  event_id UUID NULL REFERENCES events(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ministry_ai_oauth_handoffs (
  id UUID PRIMARY KEY,
  payload STRING NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
