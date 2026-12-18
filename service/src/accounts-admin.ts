// The operator's view of every account (/v1/admin/accounts*, /v1/admin/credit-settings/*, /v1/admin/credit-months).
// Called by handleAdmin after the admin token check. Errors are Japanese sentences the admin page shows as they are.
import { isCount, isText, LIMITS, parsePatch } from "./accounts-api";
import { monthKey, monthRange } from "./budget";
import type { Env } from "./contract";
import {
  FALLBACK_SETTINGS,
  accountHistory,
  accountStatus,
  addEntry,
  listAccounts,
  round1,
  saveServiceSettings,
  updateAccount,
  type AccountState,
  type AccountStatus,
  type CreditSettings,
} from "./credits";
import { redact } from "./redact";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const bad = (error: string) => json({ error }, 400);

const SEVERITY: Record<AccountState, number> = { stopped_cap: 0, stopped_no_credits: 1, on_purchase: 2, ok: 3 };

/** Credits to one decimal for the page. */
const rounded = (s: AccountStatus) => ({
  ...s,
  allowance: round1(s.allowance),
  used: round1(s.used),
  from_allowance: round1(s.from_allowance),
  from_purchase: round1(s.from_purchase),
  purchased: round1(s.purchased),
});

function sortAccounts(list: (AccountStatus & { last_used_at: number | null })[], sort: string) {
  const name = (a: AccountStatus) => `${a.app_id}\u0000${a.tenant_id}`;
  const byName = (a: AccountStatus, b: AccountStatus) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0);
  if (sort === "tenant") return list.sort(byName);
  if (sort === "usage") return list.sort((a, b) => b.used - a.used || byName(a, b));
  // attention: stopped first, then the closest to the cap.
  return list.sort((a, b) => SEVERITY[a.state] - SEVERITY[b.state] || b.used / Math.max(b.cap, 1) - a.used / Math.max(a.cap, 1) || byName(a, b));
}

async function list(env: Env, app: string | null, sort: string, now: number) {
  const [accounts, last, apps] = await Promise.all([
    listAccounts(env, app, now),
    env.DB.prepare(`SELECT app_id, tenant_id, MAX(at) AS at FROM usage_ledger${app === null ? "" : " WHERE app_id = ?"} GROUP BY app_id, tenant_id`)
      .bind(...(app === null ? [] : [app]))
      .all<{ app_id: string; tenant_id: string; at: number }>(),
    env.DB.prepare("SELECT app_id FROM accounts UNION SELECT app_id FROM credit_settings UNION SELECT app_id FROM apps ORDER BY app_id").all<{ app_id: string }>(),
  ]);
  const lastOf = new Map(last.results.map((r) => [`${r.app_id}\u0000${r.tenant_id}`, r.at]));
  const withLast = accounts.map((a) => ({ ...rounded(a), last_used_at: lastOf.get(`${a.app_id}\u0000${a.tenant_id}`) ?? null }));
  return { apps: apps.results.map((r) => r.app_id), accounts: sortAccounts(withLast, sort) };
}

async function detail(env: Env, app: string, tenant: string, now: number) {
  const [start, end] = monthRange(now);
  const account = await accountStatus(env, app, tenant, now);
  const history = await accountHistory(env, app, tenant, now);
  const group = (col: "trigger" | "user_id") =>
    env.DB.prepare(`SELECT ${col}, COUNT(*) AS calls, SUM(credits) AS credits FROM usage_ledger WHERE app_id = ? AND tenant_id = ? AND at >= ? AND at < ? GROUP BY ${col} ORDER BY credits DESC`)
      .bind(app, tenant, start, end)
      .all<Record<string, string | number>>();
  const [byTrigger, byUser] = await Promise.all([group("trigger"), group("user_id")]);
  const own = (await env.DB.prepare("SELECT allowance, cap, cap_max FROM accounts WHERE app_id = ? AND tenant_id = ?").bind(app, tenant).first<{ allowance: number | null; cap: number | null; cap_max: number | null }>())!;
  const r1 = (rows: Record<string, string | number>[]) => rows.map((x) => ({ ...x, credits: round1(Number(x.credits)) }));
  return {
    account: rounded(account),
    own: { allowance: own.allowance, cap: own.cap, cap_max: own.cap_max },
    history: { months: history.months.map((m) => ({ ...m, used: round1(m.used), from_purchase: round1(m.from_purchase) })), entries: history.entries },
    usage: { by_trigger: r1(byTrigger.results), by_user: r1(byUser.results) },
  };
}

async function settings(env: Env, app: string) {
  const r = await env.DB.prepare("SELECT allowance, cap, cap_max, multiplier FROM credit_settings WHERE app_id = ?").bind(app).first<CreditSettings>();
  return r ? { ...r, saved: true } : { ...FALLBACK_SETTINGS, saved: false };
}

function parseSettings(x: unknown): CreditSettings | string {
  const s = x as Record<string, unknown> | null;
  if (!s || !isCount(s.allowance, 0) || !isCount(s.cap, 0) || !isCount(s.cap_max, 0)) return "込み分・上限・天井は 0 から 10000000 までの整数にしてください。";
  if (typeof s.multiplier !== "number" || !(s.multiplier > 0 && s.multiplier <= 10)) return "倍率は 0 より大きく 10 以下にしてください。";
  if (s.cap > s.cap_max) return "上限の初期値は天井以下にしてください。";
  return { allowance: s.allowance, cap: s.cap, cap_max: s.cap_max, multiplier: s.multiplier };
}

/** Per service for one month: real cost, credits used, bought, refunded, granted, and the learning cost. */
async function months(env: Env, month: string | null, now: number) {
  const at = month && /^\d{4}-\d{2}$/.test(month) ? Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 15) : now;
  const [start, end] = monthRange(at);
  const [usage, entries, learn] = await env.DB.batch([
    env.DB.prepare("SELECT app_id, SUM(cost_yen) AS cost_yen, SUM(credits) AS credits FROM usage_ledger WHERE at >= ? AND at < ? GROUP BY app_id").bind(start, end),
    env.DB.prepare("SELECT app_id, kind, SUM(credits) AS credits FROM credit_entries WHERE at >= ? AND at < ? GROUP BY app_id, kind").bind(start, end),
    env.DB.prepare("SELECT app_id, SUM(cost_yen) AS cost_yen FROM learn_runs WHERE created_at >= ? AND created_at < ? GROUP BY app_id").bind(start, end),
  ]);
  const rows = new Map<string, { app_id: string; cost_yen: number; credits_used: number; credits_purchased: number; credits_refunded: number; credits_granted: number; learn_cost_yen: number }>();
  const row = (app_id: string) => {
    let r = rows.get(app_id);
    if (!r) rows.set(app_id, (r = { app_id, cost_yen: 0, credits_used: 0, credits_purchased: 0, credits_refunded: 0, credits_granted: 0, learn_cost_yen: 0 }));
    return r;
  };
  for (const u of usage.results as { app_id: string; cost_yen: number; credits: number }[]) Object.assign(row(u.app_id), { cost_yen: round1(u.cost_yen), credits_used: round1(u.credits) });
  for (const e of entries.results as { app_id: string; kind: string; credits: number }[]) {
    if (e.kind === "purchase") row(e.app_id).credits_purchased = e.credits;
    if (e.kind === "refund") row(e.app_id).credits_refunded = -e.credits;
    if (e.kind === "grant") row(e.app_id).credits_granted = e.credits;
  }
  for (const l of learn.results as { app_id: string; cost_yen: number }[]) row(l.app_id).learn_cost_yen = round1(l.cost_yen);
  return { month: monthKey(at), months: [...rows.values()].sort((a, b) => (a.app_id < b.app_id ? -1 : 1)) };
}

export async function accountsAdmin(req: Request, url: URL, env: Env, now: number): Promise<Response | null> {
  const p = url.pathname;
  if (p === "/v1/admin/accounts" && req.method === "GET") return json(await list(env, url.searchParams.get("app") || null, url.searchParams.get("sort") ?? "attention", now));
  if (p === "/v1/admin/credit-months" && req.method === "GET") return json(await months(env, url.searchParams.get("month"), now));

  const set = p.match(/^\/v1\/admin\/credit-settings\/([^/]+)$/);
  if (set) {
    const app = decodeURIComponent(set[1]);
    if (req.method === "GET") return json(await settings(env, app));
    if (req.method === "PUT") {
      const s = parseSettings(await req.json().catch(() => null));
      if (typeof s === "string") return bad(s);
      await saveServiceSettings(env, app, s, now);
      return json(await settings(env, app));
    }
    return json({ error: "not_found" }, 404);
  }

  const one = p.match(/^\/v1\/admin\/accounts\/([^/]+)\/([^/]+)(\/credits)?$/);
  if (!one) return null;
  const [app, tenant] = [decodeURIComponent(one[1]), decodeURIComponent(one[2])];
  if (!one[3] && req.method === "GET") return json(await detail(env, app, tenant, now));
  if (!one[3] && req.method === "PATCH") {
    const body = await req.json().catch(() => null);
    const patch = body && typeof body === "object" && !Array.isArray(body) ? parsePatch(body as Record<string, unknown>, true) : null;
    if (!patch) return bad(`会社名は${LIMITS.name}文字まで、込み分・上限・天井は 0 から 10000000 までの整数（空欄はサービスの値）にしてください。`);
    const r = await updateAccount(env, app, tenant, patch, now);
    if ("error" in r) return bad(`上限は天井（${r.cap_max}）以下にしてください。`);
    return json(rounded(r));
  }
  if (one[3] && req.method === "POST") {
    const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!b || (b.kind !== "grant" && b.kind !== "adjust")) return bad("種類は付与か調整にしてください。");
    const okCount = b.kind === "grant" ? isCount(b.credits, 1) : isCount(b.credits, -LIMITS.credits) && b.credits !== 0;
    if (!okCount) return bad(b.kind === "grant" ? "付与する数は 1 以上の整数にしてください。" : "調整する数は 0 以外の整数にしてください。");
    if (!isText(b.note, LIMITS.note)) return bad("理由を書いてください。");
    if (!isText(b.ref_id, LIMITS.ref)) return bad("送り直してください（番号がありません）。");
    const r = await addEntry(env, app, tenant, { kind: b.kind, credits: b.credits as number, ref_id: b.ref_id, note: redact(b.note.trim()), actor: "operator" }, now);
    if ("error" in r) return json({ error: "同じ番号で違う内容がすでに記録されています。画面を開き直してください。" }, 409);
    return json({ entry: r.entry, account: rounded(r.status), ...(r.replayed ? { replayed: true } : {}) }, r.replayed ? 200 : 201);
  }
  return json({ error: "not_found" }, 404);
}
