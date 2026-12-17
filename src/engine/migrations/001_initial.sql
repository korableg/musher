CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  key TEXT,
  flow TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  outcome TEXT,
  error TEXT,
  waiting TEXT,          -- JSON: {node, key, form}
  skip TEXT NOT NULL,    -- JSON: [node ids]
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE INDEX runs_key ON runs (key);
CREATE TABLE checkpoints (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  node TEXT NOT NULL,
  state TEXT NOT NULL,   -- JSON
  cursor TEXT NOT NULL,  -- JSON: {node, counters, stack}
  ts TEXT NOT NULL,
  PRIMARY KEY (run, seq)
);
CREATE TABLE progress (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,   -- JSON
  PRIMARY KEY (run, node, key)
);
CREATE TABLE effects (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('intent', 'done')),
  result TEXT NOT NULL,  -- JSON
  PRIMARY KEY (run, key)
);
CREATE TABLE aliases (
  key TEXT NOT NULL,
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  PRIMARY KEY (key, run)
);
