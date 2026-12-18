// Credits per account (service × company): the monthly allowance, purchased credits and the monthly cap.
// Design: docs/superpowers/specs/2026-12-18-mimo-credits-design.md
// Usage is in usage_ledger.credits, purchases etc. in credit_entries (append only), months in account_months
// (opened at first use, closed once over). Balances are computed from these records on every read.
import { monthKey, monthRange } from "./budget";
import type { Env } from "./contract";

export type CreditSettings = { allowance: number; cap: number; cap_max: number; multiplier: number };

/** A service with no settings saved yet: the old free 500 yen a month, cap 5× and ceiling 20× of it. */
export const FALLBACK_SETTINGS: CreditSettings = { allowance: 1000, cap: 5000, cap_max: 20000, multiplier: 2 };

export type AccountState = "ok" | "on_purchase" | "stopped_no_credits" | "stopped_cap";

export type AccountStatus = {
  app_id: string;
  tenant_id: string;
  name: string | null;
  month: string;
  allowance: number;
  used: number;
  from_allowance: number;
  from_purchase: number;
  purchased: number;
  cap: number;
  cap_max: number;
  state: AccountState;
};

export const round1 = (n: number): number => Math.round(n * 10) / 10;

export async function serviceSettings(env: Env, app_id: string): Promise<CreditSettings> {
  const r = await env.DB.prepare("SELECT allowance, cap, cap_max, multiplier FROM credit_settings WHERE app_id = ?").bind(app_id).first<CreditSettings>();
  return r ?? { ...FALLBACK_SETTINGS };
}

export function stateOf(n: { used: number; allowance: number; purchased: number; cap: number }): AccountState {
  if (n.used >= n.cap) return "stopped_cap";
  if (n.used >= n.allowance) return n.purchased > 0 ? "on_purchase" : "stopped_no_credits";
  return "ok";
}

export const isStopped = (s: AccountStatus): boolean => s.state === "stopped_cap" || s.state === "stopped_no_credits";

/** Closes every open month that is over: its used credits and what came from purchased credits. */
export async function closePastMonths(env: Env, at: number, app_id?: string, tenant_id?: string): Promise<void> {
  const where = ["closed = 0", "end_at <= ?"];
  const args: unknown[] = [at];
  if (app_id !== undefined) where.push("app_id = ?"), args.push(app_id);
  if (tenant_id !== undefined) where.push("tenant_id = ?"), args.push(tenant_id);
  const sum = `(SELECT COALESCE(SUM(u.credits), 0) FROM usage_ledger u
                WHERE u.app_id = account_months.app_id AND u.tenant_id = account_months.tenant_id
                  AND u.at >= account_months.start_at AND u.at < account_months.end_at)`;
  await env.DB.prepare(`UPDATE account_months SET used = ${sum}, from_purchase = MAX(0, ${sum} - allowance), closed = 1 WHERE ${where.join(" AND ")}`)
    .bind(...args)
    .run();
}

type AccountRow = { name: string | null; allowance: number | null; cap: number | null; cap_max: number | null };

/** This month's numbers for one account. Creates the account and this month's row when missing. */
export async function accountStatus(env: Env, app_id: string, tenant_id: string, at: number): Promise<AccountStatus> {
  const month = monthKey(at);
  const [start, end] = monthRange(at);
  await env.DB.prepare("INSERT OR IGNORE INTO accounts (app_id, tenant_id, created_month) VALUES (?, ?, ?)").bind(app_id, tenant_id, month).run();
  await closePastMonths(env, at, app_id, tenant_id);
  const settings = await serviceSettings(env, app_id);
  const acc = (await env.DB.prepare("SELECT name, allowance, cap, cap_max FROM accounts WHERE app_id = ? AND tenant_id = ?").bind(app_id, tenant_id).first<AccountRow>())!;
  await env.DB.prepare("INSERT OR IGNORE INTO account_months (app_id, tenant_id, month, start_at, end_at, allowance) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(app_id, tenant_id, month, start, end, acc.allowance ?? settings.allowance)
    .run();
  const [row, used, entries, closed] = await env.DB.batch([
    env.DB.prepare("SELECT allowance FROM account_months WHERE app_id = ? AND tenant_id = ? AND month = ?").bind(app_id, tenant_id, month),
    env.DB.prepare("SELECT COALESCE(SUM(credits), 0) AS v FROM usage_ledger WHERE app_id = ? AND tenant_id = ? AND at >= ? AND at < ?").bind(app_id, tenant_id, start, end),
    env.DB.prepare("SELECT COALESCE(SUM(credits), 0) AS v FROM credit_entries WHERE app_id = ? AND tenant_id = ?").bind(app_id, tenant_id),
    env.DB.prepare("SELECT COALESCE(SUM(from_purchase), 0) AS v FROM account_months WHERE app_id = ? AND tenant_id = ? AND closed = 1").bind(app_id, tenant_id),
  ]);
  const v = (r: D1Result) => Number((r.results[0] as { v: number }).v);
  return build({
    app_id,
    tenant_id,
    name: acc.name,
    month,
    allowance: (row.results[0] as { allowance: number }).allowance,
    used: v(used),
    entries: v(entries),
    closedFromPurchase: v(closed),
    cap: acc.cap ?? settings.cap,
    cap_max: acc.cap_max ?? settings.cap_max,
  });
}

/** The numbers of an account from its sums (shared with the list of all accounts). */
export function build(x: {
  app_id: string;
  tenant_id: string;
  name: string | null;
  month: string;
  allowance: number;
  used: number;
  entries: number;
  closedFromPurchase: number;
  cap: number;
  cap_max: number;
}): AccountStatus {
  const from_allowance = Math.min(x.used, x.allowance);
  const from_purchase = Math.max(0, x.used - x.allowance);
  const purchased = x.entries - x.closedFromPurchase - from_purchase;
  return {
    app_id: x.app_id,
    tenant_id: x.tenant_id,
    name: x.name,
    month: x.month,
    allowance: x.allowance,
    used: x.used,
    from_allowance,
    from_purchase,
    purchased,
    cap: x.cap,
    cap_max: x.cap_max,
    state: stateOf({ used: x.used, allowance: x.allowance, purchased, cap: x.cap }),
  };
}
