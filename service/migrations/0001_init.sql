-- Apps that connect to Mimo. secret_name names the Worker secret holding the app's key.
CREATE TABLE apps (
  app_id TEXT PRIMARY KEY,
  base_url TEXT NOT NULL,
  origin TEXT NOT NULL,
  secret_name TEXT NOT NULL
);

-- Monthly AI budget per tenant (yen). Missing row = DEFAULT_BUDGET_YEN.
CREATE TABLE tenant_budgets (
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  budget_yen INTEGER NOT NULL,
  PRIMARY KEY (app_id, tenant_id)
);

-- One row per model call. Never purged.
CREATE TABLE usage_ledger (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_yen REAL NOT NULL
);
CREATE INDEX usage_ledger_tenant_at ON usage_ledger (app_id, tenant_id, at);

-- Proposals the user acted on. Redacted; purged after 30 days.
CREATE TABLE proposal_log (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  option_label TEXT NOT NULL,
  action TEXT NOT NULL,
  result_ok INTEGER NOT NULL,
  result_message TEXT NOT NULL
);
CREATE INDEX proposal_log_at ON proposal_log (at);

-- Budget alerts already sent (80 / 100), one per tenant, month and level.
CREATE TABLE budget_alerts (
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  month TEXT NOT NULL,
  level INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (app_id, tenant_id, month, level)
);
