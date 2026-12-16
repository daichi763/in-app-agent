-- Which AI provider and models Mimo uses, chosen on the admin screen. One row (id = 1).
-- Until it is saved, the Worker's MODEL_ROUTES applies.
CREATE TABLE ai_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider TEXT NOT NULL,
  routes TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
