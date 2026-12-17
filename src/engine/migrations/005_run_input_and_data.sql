ALTER TABLE runs ADD COLUMN request TEXT NOT NULL DEFAULT '';      -- RunInput.request
ALTER TABLE runs ADD COLUMN repo TEXT NOT NULL DEFAULT '';         -- RunInput.repo
ALTER TABLE runs ADD COLUMN worktrees TEXT NOT NULL DEFAULT '[]';  -- JSON: the worktrees the run's steps made
ALTER TABLE runs ADD COLUMN remarks TEXT NOT NULL DEFAULT '[]';    -- JSON: remarks no committed checkpoint took yet
UPDATE runs SET
  request = COALESCE((SELECT json_extract(c.state, '$.input.request') FROM checkpoints c
                      WHERE c.run = runs.id AND json_valid(c.state) ORDER BY c.seq DESC LIMIT 1), ''),
  repo = COALESCE((SELECT json_extract(c.state, '$.input.repo') FROM checkpoints c
                   WHERE c.run = runs.id AND json_valid(c.state) ORDER BY c.seq DESC LIMIT 1), ''),
  worktrees = COALESCE((SELECT json_extract(c.state, '$.worktrees') FROM checkpoints c
                        WHERE c.run = runs.id AND json_valid(c.state) ORDER BY c.seq DESC LIMIT 1), '[]');
ALTER TABLE checkpoints DROP COLUMN state;                   -- the scenario's state is its own now: opaque data
ALTER TABLE checkpoints ADD COLUMN data BLOB;                -- the scenario's bytes (NULL: older rows, no resume)
ALTER TABLE runs RENAME COLUMN outcome TO ending;            -- JSON: {result: done|stopped, node} of a done run
UPDATE runs SET ending = CASE WHEN status = 'done' THEN json_object(
  'result', CASE WHEN ending IS NULL OR ending IN ('', 'done') THEN 'done' ELSE 'stopped' END,
  'node', COALESCE((SELECT c.node FROM checkpoints c WHERE c.run = runs.id AND c.node <> 'end'
                    ORDER BY c.seq DESC LIMIT 1), '')) END;
