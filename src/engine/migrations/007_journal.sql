CREATE TABLE journal (
  seq INTEGER PRIMARY KEY,   -- over every run: a run's entries in order by it
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  node TEXT,                 -- NULL: the run's own
  kind TEXT NOT NULL,
  body TEXT NOT NULL,        -- JSON: JournalBody
  ts TEXT NOT NULL
);
CREATE INDEX journal_run ON journal (run, seq);
UPDATE checkpoints SET view = json_remove(view, '$.vars')    -- the supervisor reads musher's journal now
WHERE view IS NOT NULL AND json_valid(view);
