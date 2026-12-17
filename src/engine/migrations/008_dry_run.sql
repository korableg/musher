ALTER TABLE runs ADD COLUMN dry_run INTEGER;  -- 1: started with --dry-run, 0: live (NULL: older runs, unknown)
