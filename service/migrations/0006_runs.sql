-- Doing it for the user: a run beside a guide (same id), what users started, and wishes no guide could meet.
-- steps, params and targets hold JSON text. A run has places of its own, so a guide in use never moves with it.
CREATE TABLE guide_runs (
  app_id TEXT NOT NULL,
  guide_id TEXT NOT NULL,
  steps TEXT NOT NULL,
  params TEXT NOT NULL,
  targets TEXT NOT NULL,
  -- Seen by learning, never said by the AI: none = guidance only, view = changes nothing, unknown = treated as change.
  effect TEXT NOT NULL CHECK (effect IN ('none','view','change','unknown')),
  download INTEGER NOT NULL DEFAULT 0,
  -- A page it uses sounds like money, permissions or deleting: allowing it takes one more check mark.
  warned INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  verified_version TEXT,
  allowed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, guide_id)
);

-- What Mimo operated for whom, without the values. Holds tenant and user ids: purged after 30 days.
CREATE TABLE run_log (
  run_id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  guide_id TEXT NOT NULL,
  title TEXT NOT NULL,
  effect TEXT NOT NULL,
  -- When the last press was allowed (once per run).
  committed_at INTEGER,
  outcome TEXT,
  step INTEGER,
  ended_at INTEGER
);
CREATE INDEX run_log_guide_at ON run_log (app_id, guide_id, at);

-- Wishes users chose to send. No user id or name. Purged after 180 days.
CREATE TABLE feature_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  wish TEXT NOT NULL,
  purpose TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX feature_requests_app_at ON feature_requests (app_id, at);
