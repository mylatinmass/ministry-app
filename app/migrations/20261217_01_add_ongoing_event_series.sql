CREATE TABLE IF NOT EXISTS event_recurring_series (
  id UUID PRIMARY KEY,
  created_by UUID NOT NULL REFERENCES ministry_accounts(id),
  event_input JSONB NOT NULL,
  next_ordinal INT NOT NULL CHECK (next_ordinal >= 0),
  extend_at TIMESTAMPTZ NOT NULL,
  stopped_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS event_recurring_series_due_idx
  ON event_recurring_series (extend_at) WHERE stopped_at IS NULL;
