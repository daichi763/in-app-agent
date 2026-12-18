// Cost of each model call, the usage ledger and the monthly per-tenant cap.
import type { Env } from "./contract";
import { serviceSettings } from "./credits";
import { modelInfo, type Rates } from "./models";

export type Usage = {
  input_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens: number;
};

/** Unknown models are priced as Opus 5.5, the highest price in the list. */
const FALLBACK = modelInfo("claude-opus-5-5")!;

function ratesFor(model: string, totalInput: number): Rates {
  const m = modelInfo(model) ?? FALLBACK;
  return m.long && totalInput > m.long.over ? m.long.rates : m.rates;
}

export function costYen(model: string, u: Usage, fx: number): number {
  const write = u.cache_creation_input_tokens ?? 0;
  const read = u.cache_read_input_tokens ?? 0;
  const r = ratesFor(model, u.input_tokens + write + read);
  const usd = (u.input_tokens * r.input + write * r.write + read * r.read + u.output_tokens * r.output) / 1e6;
  return usd * fx;
}

const JST_MS = 9 * 3600_000;

/** "YYYY-MM" of the given epoch-ms instant, in Japan time. */
export function monthKey(at: number): string {
  const d = new Date(at + JST_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** [start, end) of the Japan-time month containing `at`, as epoch ms. */
export function monthRange(at: number): [number, number] {
  const d = new Date(at + JST_MS);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return [Date.UTC(y, m, 1) - JST_MS, Date.UTC(y, m + 1, 1) - JST_MS];
}

export async function recordUsage(
  env: Env,
  row: { at: number; app_id: string; tenant_id: string; user_id: string; trigger: string; model: string; usage: Usage },
): Promise<number> {
  const u = row.usage;
  const yen = costYen(row.model, u, Number(env.FX_JPY_PER_USD) || 150);
  // Credits at the service's multiplier of this moment: a later change does not reprice past calls.
  const credits = yen * (await serviceSettings(env, row.app_id)).multiplier;
  await env.DB.prepare(
    `INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen, credits)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(row.at, row.app_id, row.tenant_id, row.user_id, row.trigger, row.model, u.input_tokens, u.cache_creation_input_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.output_tokens, yen, credits)
    .run();
  return yen;
}

export async function budgetStatus(
  env: Env,
  app_id: string,
  tenant_id: string,
  at: number,
  opts: { claimAlert?: boolean } = {},
): Promise<{ used: number; cap: number; allowed: boolean; newAlert: 80 | 100 | null }> {
  const [start, end] = monthRange(at);
  const [sum, budget] = await env.DB.batch([
    env.DB.prepare("SELECT COALESCE(SUM(cost_yen), 0) AS used FROM usage_ledger WHERE app_id = ? AND tenant_id = ? AND at >= ? AND at < ?").bind(app_id, tenant_id, start, end),
    env.DB.prepare("SELECT budget_yen FROM tenant_budgets WHERE app_id = ? AND tenant_id = ?").bind(app_id, tenant_id),
  ]);
  const used = Number((sum.results[0] as { used: number }).used);
  const row = budget.results[0] as { budget_yen: number } | undefined;
  const cap = row ? row.budget_yen : Number(env.DEFAULT_BUDGET_YEN) || 500;

  let newAlert: 80 | 100 | null = null;
  if (opts.claimAlert === false) return { used, cap, allowed: used < cap, newAlert };
  const month = monthKey(at);
  for (const level of [80, 100] as const) {
    if (used < (cap * level) / 100) continue;
    const r = await env.DB.prepare("INSERT OR IGNORE INTO budget_alerts (app_id, tenant_id, month, level, at) VALUES (?, ?, ?, ?, ?)")
      .bind(app_id, tenant_id, month, level, at)
      .run();
    if (r.meta.changes > 0) newAlert = level; // the higher level wins when both are new
  }
  return { used, cap, allowed: used < cap, newAlert };
}

/** Body of PUT /v1/tenants/:tenant_id/budget. */
export function parseBudgetBody(body: string): number | null {
  try {
    const v = JSON.parse(body)?.budget_yen;
    return Number.isInteger(v) && v >= 0 ? v : null;
  } catch {
    return null;
  }
}

export async function setBudget(env: Env, app_id: string, tenant_id: string, budget_yen: number): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO tenant_budgets (app_id, tenant_id, budget_yen) VALUES (?, ?, ?) ON CONFLICT (app_id, tenant_id) DO UPDATE SET budget_yen = excluded.budget_yen",
  )
    .bind(app_id, tenant_id, budget_yen)
    .run();
}
