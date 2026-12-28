CREATE TABLE IF NOT EXISTS ministry_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ministry_id UUID NOT NULL REFERENCES ministries(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 150),
  drive_id TEXT NOT NULL,
  resource_key TEXT,
  updated_by UUID REFERENCES ministry_accounts(id) ON DELETE SET NULL,
  UNIQUE (ministry_id, drive_id)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ministry_files TO ministry_app;
