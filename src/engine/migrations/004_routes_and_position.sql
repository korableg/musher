ALTER TABLE runs DROP COLUMN fingerprint;                    -- the scenario checks its graph itself (INVALID_CURSOR)
ALTER TABLE runs ADD COLUMN routes TEXT NOT NULL DEFAULT '[]'; -- JSON: --route as typed
ALTER TABLE checkpoints RENAME COLUMN cursor TO position;    -- JSON: the scenario's Position, null at the end
ALTER TABLE checkpoints ADD COLUMN view TEXT;                -- JSON: what a frontend shows (NULL: older rows)
