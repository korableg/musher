CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  run TEXT REFERENCES runs (id) ON DELETE CASCADE, -- NULL: given to no run yet
  kind TEXT NOT NULL CHECK (kind IN ('image', 'file')),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  created TEXT NOT NULL
);
CREATE INDEX attachments_run ON attachments (run);
