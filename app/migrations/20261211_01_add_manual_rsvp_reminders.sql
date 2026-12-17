CREATE TABLE IF NOT EXISTS event_rsvp_reminder_runs (
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  reminder_date DATE NOT NULL,
  PRIMARY KEY (event_id, reminder_date)
);
