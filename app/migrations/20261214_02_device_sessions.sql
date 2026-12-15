CREATE TABLE IF NOT EXISTS ministry_device_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  password_stamp TEXT NOT NULL,
  device_name TEXT NOT NULL,
  refresh_hash TEXT UNIQUE,
  previous_hash TEXT,
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at TIMESTAMPTZ,
  auth_method TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ministry_passkeys (
  id TEXT PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  counter INT8 NOT NULL,
  device_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ministry_webauthn_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge TEXT NOT NULL,
  purpose TEXT NOT NULL,
  session_id UUID REFERENCES ministry_device_sessions(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '5 minutes'
);
CREATE INDEX IF NOT EXISTS ministry_sessions_account ON ministry_device_sessions(account_id, expires_at);
CREATE INDEX IF NOT EXISTS ministry_sessions_previous ON ministry_device_sessions(previous_hash);
CREATE INDEX IF NOT EXISTS ministry_keys_account ON ministry_passkeys(account_id);
CREATE INDEX IF NOT EXISTS ministry_challenges_expiry ON ministry_webauthn_challenges(expires_at);
