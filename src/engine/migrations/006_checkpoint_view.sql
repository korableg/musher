UPDATE checkpoints SET view = json_object(                   -- the view as the contract has it now: stages, no labels
  'stages', json(COALESCE(json_extract(view, '$.progress.stages'), '[]')),
  'limits', json('[]'),                                      -- the next checkpoint brings them
  'summary', NULL,                                           -- a table now: the next checkpoint brings it
  'vars', json(COALESCE(json_extract(view, '$.vars'), '{}')),
  'workspace', CASE WHEN json_type(view, '$.workspace') = 'object' THEN json(json_extract(view, '$.workspace')) END)
WHERE view IS NOT NULL AND json_valid(view);
UPDATE runs SET status = 'interrupted', waiting = NULL WHERE waiting IS NOT NULL;  -- a form of the old shape: the
DELETE FROM progress WHERE key LIKE 'ask:%';                 -- step runs again and asks it anew, its answers dropped
