-- Not applied yet. The yen budgets were moved into accounts.allowance by 0005; credits replace them (and their alerts).
-- Keep the old tables for one release, so the version running during the deploy keeps working and a rollback stays possible.
-- Once the credits version has run in production for a while, copy this file to migrations/ with the next number and apply it.
DROP TABLE tenant_budgets;
DROP TABLE budget_alerts;
