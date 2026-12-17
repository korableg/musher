ALTER TABLE runs ADD COLUMN scenario TEXT;      -- the real musher.yaml the run started with (NULL: older runs)
ALTER TABLE runs ADD COLUMN owner_pid INTEGER;  -- the lease: the process driving the run (NULL: none)
ALTER TABLE runs ADD COLUMN owner_host TEXT;
ALTER TABLE runs ADD COLUMN owner_token TEXT;
ALTER TABLE runs ADD COLUMN owner_seen TEXT;    -- its last heartbeat
