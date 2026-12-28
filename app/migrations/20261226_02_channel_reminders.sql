CREATE TABLE IF NOT EXISTS ministry_channel_reminders (
  account_id UUID PRIMARY KEY REFERENCES ministry_accounts(id) ON DELETE CASCADE,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  last_sent_at TIMESTAMPTZ,
  claim_id UUID,
  last_failure_at TIMESTAMPTZ
);
