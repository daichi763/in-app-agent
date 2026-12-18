-- Credits (design: docs/superpowers/specs/2026-12-18-mimo-credits-design.md).
-- 1 credit = 1 yen before tax. Each model call costs its real cost in yen times the service's multiplier.

-- Credits each model call used, at the multiplier of that moment. Older rows are priced at the default 2.
ALTER TABLE usage_ledger ADD COLUMN credits REAL NOT NULL DEFAULT 0;
UPDATE usage_ledger SET credits = cost_yen * 2;

-- Per service (app). A missing row = the built-in fallback (FALLBACK_SETTINGS in src/credits.ts).
CREATE TABLE credit_settings (
  app_id TEXT PRIMARY KEY,
  allowance INTEGER NOT NULL,
  cap INTEGER NOT NULL,
  cap_max INTEGER NOT NULL,
  multiplier REAL NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One row per company of a service. NULL allowance / cap / cap_max = the service's value.
-- Months before created_month are never counted.
CREATE TABLE accounts (
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT,
  allowance INTEGER,
  cap INTEGER,
  cap_max INTEGER,
  created_month TEXT NOT NULL,
  PRIMARY KEY (app_id, tenant_id)
);

-- One row per account and month: opened at the month's first use with that month's allowance,
-- closed once the month is over (used and from_purchase filled in). Never deleted.
CREATE TABLE account_months (
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  month TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  allowance INTEGER NOT NULL,
  used REAL,
  from_purchase REAL,
  closed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app_id, tenant_id, month)
);
CREATE INDEX account_months_open ON account_months (closed, end_at);

-- Purchases, refunds (negative), grants and adjustments. Append only, never deleted.
CREATE TABLE credit_entries (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  credits INTEGER NOT NULL,
  ref_id TEXT NOT NULL,
  refund_of TEXT,
  note TEXT,
  actor TEXT NOT NULL,
  UNIQUE (app_id, tenant_id, ref_id)
);
CREATE INDEX credit_entries_refund_of ON credit_entries (app_id, tenant_id, refund_of);

-- Each alert once per account and month.
CREATE TABLE credit_alerts (
  app_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  month TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (app_id, tenant_id, month, kind)
);

-- A company's yen budget was free AI up to that cost: keep the same real cost as its allowance.
INSERT INTO accounts (app_id, tenant_id, allowance, created_month)
  SELECT app_id, tenant_id, budget_yen * 2, strftime('%Y-%m', 'now', '+9 hours') FROM tenant_budgets;
