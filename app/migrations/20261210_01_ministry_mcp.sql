CREATE TABLE IF NOT EXISTS ministry_mcp_approvals (
  user_id UUID PRIMARY KEY REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  approved_by UUID NOT NULL REFERENCES ministry_accounts(id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ministry_mcp_codes (
  code_hash STRING PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  ministry_id UUID NOT NULL REFERENCES ministries(id) ON DELETE CASCADE,
  client_id STRING NOT NULL,
  redirect_uri STRING NOT NULL,
  challenge STRING NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS ministry_mcp_tokens (
  token_hash STRING PRIMARY KEY,
  refresh_hash STRING NOT NULL UNIQUE,
  user_id UUID NOT NULL REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  ministry_id UUID NOT NULL REFERENCES ministries(id) ON DELETE CASCADE,
  client_id STRING NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  refresh_expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS ministry_mcp_event_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  ministry_id UUID NOT NULL REFERENCES ministries(id) ON DELETE CASCADE,
  form JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '7 days')
);
