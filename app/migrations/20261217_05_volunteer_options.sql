ALTER TABLE template_responsibilities ADD COLUMN IF NOT EXISTS volunteer_options JSONB NOT NULL DEFAULT '{}';
ALTER TABLE event_responsibilities ADD COLUMN IF NOT EXISTS volunteer_options JSONB NOT NULL DEFAULT '{}';
ALTER TABLE events ADD COLUMN IF NOT EXISTS contributions_enabled BOOL NOT NULL DEFAULT false;
ALTER TABLE responsibility_assignments ADD COLUMN IF NOT EXISTS contribution VARCHAR(150);
GRANT SELECT, INSERT, UPDATE ON TABLE template_responsibilities, event_responsibilities, events, responsibility_assignments TO ministry_app;
