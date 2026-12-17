-- Screen guides: places on an app's screens (targets) and step-by-step guides that point at them.
-- locator, phrases, steps and pages hold JSON text.
CREATE TABLE guide_targets (
  app_id TEXT NOT NULL,
  id TEXT NOT NULL,
  page TEXT NOT NULL,
  label TEXT NOT NULL,
  description TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('one','scope')),
  locator TEXT NOT NULL,
  PRIMARY KEY (app_id, id)
);

CREATE TABLE guides (
  app_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  phrases TEXT NOT NULL,
  steps TEXT NOT NULL,
  pages TEXT NOT NULL,
  related_action TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','approved','broken','disabled')),
  learned_version TEXT,
  learned_at INTEGER,
  verified_version TEXT,
  status_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, id)
);

-- "Could not find the place" reports from widgets. Holds tenant and user ids: purged after 30 days.
CREATE TABLE guide_misses (
  id INTEGER PRIMARY KEY,
  app_id TEXT NOT NULL,
  guide_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX guide_misses_guide_at ON guide_misses (app_id, guide_id, at);

-- The manifest version the app last answered with (the admin screen compares guides against it).
ALTER TABLE apps ADD COLUMN manifest_version TEXT;
ALTER TABLE apps ADD COLUMN manifest_seen_at INTEGER;
