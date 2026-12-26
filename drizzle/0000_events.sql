CREATE TABLE IF NOT EXISTS completion_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  run_id TEXT NOT NULL,
  terminal_status TEXT NOT NULL CHECK (terminal_status IN ('complete','failed','test')),
  fingerprint TEXT NOT NULL,
  received_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','sent','rejected','uncertain')),
  comment_id TEXT,
  UNIQUE(provider, run_id)
);
