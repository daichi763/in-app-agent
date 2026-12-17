-- Learning how an app is used: a learning account per app, the runs, and the latest screenshot of each page.
-- login_fields and state hold JSON text. Screenshots are of the learning account only (no personal data).
CREATE TABLE learn_accounts (
  app_id TEXT PRIMARY KEY,
  login_url TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  token_path TEXT NOT NULL DEFAULT '/mimo/token',
  login_fields TEXT,
  model TEXT,
  cap_yen INTEGER NOT NULL DEFAULT 3000,
  updated_at INTEGER NOT NULL
);

CREATE TABLE learn_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual','version')),
  version TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed')),
  state TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  summary TEXT,
  cost_yen REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX learn_runs_app ON learn_runs (app_id, created_at);

CREATE TABLE learn_shots (
  app_id TEXT NOT NULL,
  page TEXT NOT NULL,
  version TEXT,
  at INTEGER NOT NULL,
  image BLOB NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  PRIMARY KEY (app_id, page)
);

ALTER TABLE guides ADD COLUMN note TEXT;
ALTER TABLE guide_targets ADD COLUMN box TEXT;
