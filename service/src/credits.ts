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
  const cap = Math.min(x.cap, x.cap_max); // a company's own cap stays under a ceiling lowered later, and the other way round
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
    cap,
    cap_max: x.cap_max,
    state: stateOf({ used: x.used, allowance: x.allowance, purchased, cap }),
  };
}

// ---------- entries ----------

export type EntryKind = "purchase" | "refund" | "grant" | "adjust";
/** `credits` is always positive, except for an adjustment. A refund is stored negative. */
export type EntryInput = { kind: EntryKind; credits: number; ref_id: string; refund_of?: string; note?: string; actor: "service" | "operator" };
export type CreditEntry = { id: number; at: number; kind: EntryKind; credits: number; ref_id: string; refund_of: string | null; note: string | null; actor: string };
export type EntryError = "ref_conflict" | "unknown_purchase" | "over_refund";

const findRef = (env: Env, app_id: string, tenant_id: string, ref_id: string) =>
  env.DB.prepare("SELECT id, at, kind, credits, ref_id, refund_of, note, actor FROM credit_entries WHERE app_id = ? AND tenant_id = ? AND ref_id = ?")
    .bind(app_id, tenant_id, ref_id)
    .first<CreditEntry>();

/** Adds one entry. The same ref_id again: the earlier entry if it is the same, else ref_conflict. */
export async function addEntry(
  env: Env,
  app_id: string,
  tenant_id: string,
  input: EntryInput,
  at: number,
): Promise<{ entry: CreditEntry; replayed: boolean; status: AccountStatus } | { error: EntryError }> {
  const stored = input.kind === "refund" ? -input.credits : input.credits;
  const refundOf = input.kind === "refund" ? (input.refund_of ?? null) : null;
  const replay = async (e: CreditEntry) =>
    e.kind === input.kind && e.credits === stored && (e.refund_of ?? null) === refundOf
      ? { entry: e, replayed: true, status: await accountStatus(env, app_id, tenant_id, at) }
      : { error: "ref_conflict" as const };

  const existing = await findRef(env, app_id, tenant_id, input.ref_id);
  if (existing) return replay(existing);

  if (input.kind === "refund") {
    const [purchase, refunded] = await env.DB.batch([
      env.DB.prepare("SELECT credits FROM credit_entries WHERE app_id = ? AND tenant_id = ? AND ref_id = ? AND kind = 'purchase'").bind(app_id, tenant_id, refundOf),
      env.DB.prepare("SELECT COALESCE(-SUM(credits), 0) AS v FROM credit_entries WHERE app_id = ? AND tenant_id = ? AND refund_of = ?").bind(app_id, tenant_id, refundOf),
    ]);
    const bought = purchase.results[0] as { credits: number } | undefined;
    if (!bought) return { error: "unknown_purchase" };
    const left = bought.credits - Number((refunded.results[0] as { v: number }).v);
    // Only what is unused: never more than the purchase still holds, nor than the balance.
    if (input.credits > left || input.credits > (await accountStatus(env, app_id, tenant_id, at)).purchased) return { error: "over_refund" };
  }

  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO credit_entries (at, app_id, tenant_id, kind, credits, ref_id, refund_of, note, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(at, app_id, tenant_id, input.kind, stored, input.ref_id, refundOf, input.note ?? null, input.actor)
    .run();
  const entry = (await findRef(env, app_id, tenant_id, input.ref_id))!;
  if (r.meta.changes === 0) return replay(entry); // the same ref_id came in at the same time
  return { entry, replayed: false, status: await accountStatus(env, app_id, tenant_id, at) };
}

// ---------- changes ----------

export type AccountPatch = { name?: string | null; allowance?: number | null; cap?: number | null; cap_max?: number | null };

/** Changes an account. null = back to the service's value. cap_max is for the operator only (callers drop it). */
export async function updateAccount(
  env: Env,
  app_id: string,
  tenant_id: string,
  patch: AccountPatch,
  at: number,
): Promise<AccountStatus | { error: "over_cap_max"; cap_max: number }> {
  await env.DB.prepare("INSERT OR IGNORE INTO accounts (app_id, tenant_id, created_month) VALUES (?, ?, ?)").bind(app_id, tenant_id, monthKey(at)).run();
  const settings = await serviceSettings(env, app_id);
  const acc = (await env.DB.prepare("SELECT name, allowance, cap, cap_max FROM accounts WHERE app_id = ? AND tenant_id = ?").bind(app_id, tenant_id).first<AccountRow>())!;
  const capMax = ("cap_max" in patch ? patch.cap_max : acc.cap_max) ?? settings.cap_max;
  const cap = ("cap" in patch ? patch.cap : acc.cap) ?? settings.cap;
  if (("cap" in patch || "cap_max" in patch) && cap > capMax) return { error: "over_cap_max", cap_max: capMax };

  const fields = (["name", "allowance", "cap", "cap_max"] as const).filter((k) => k in patch);
  if (fields.length) {
    await env.DB.prepare(`UPDATE accounts SET ${fields.map((k) => `${k} = ?`).join(", ")} WHERE app_id = ? AND tenant_id = ?`)
      .bind(...fields.map((k) => patch[k] ?? null), app_id, tenant_id)
      .run();
  }
  // A new allowance counts from this month: earlier months keep the one they had.
  if ("allowance" in patch) {
    await env.DB.prepare("UPDATE account_months SET allowance = ? WHERE app_id = ? AND tenant_id = ? AND month = ? AND closed = 0")
      .bind(patch.allowance ?? settings.allowance, app_id, tenant_id, monthKey(at))
      .run();
  }
  return accountStatus(env, app_id, tenant_id, at);
}

/** Saves a service's settings; this month's allowance moves for its accounts without their own. */
export async function saveServiceSettings(env: Env, app_id: string, s: CreditSettings, at: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO credit_settings (app_id, allowance, cap, cap_max, multiplier, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_id) DO UPDATE SET allowance = excluded.allowance, cap = excluded.cap, cap_max = excluded.cap_max, multiplier = excluded.multiplier, updated_at = excluded.updated_at`,
    ).bind(app_id, s.allowance, s.cap, s.cap_max, s.multiplier, at),
    env.DB.prepare(
      `UPDATE account_months SET allowance = ? WHERE app_id = ? AND month = ? AND closed = 0
         AND tenant_id IN (SELECT tenant_id FROM accounts WHERE app_id = ? AND allowance IS NULL)`,
    ).bind(s.allowance, app_id, monthKey(at), app_id),
  ]);
}

// ---------- reading ----------

export type MonthRow = { month: string; allowance: number; used: number; from_purchase: number; closed: boolean };

/** The last 12 months (this one in progress) and the last 100 entries, newest first. */
export async function accountHistory(env: Env, app_id: string, tenant_id: string, at: number): Promise<{ months: MonthRow[]; entries: CreditEntry[] }> {
  const now = await accountStatus(env, app_id, tenant_id, at);
  const [months, entries] = await env.DB.batch([
    env.DB.prepare("SELECT month, allowance, used, from_purchase, closed FROM account_months WHERE app_id = ? AND tenant_id = ? ORDER BY month DESC LIMIT 12").bind(app_id, tenant_id),
    env.DB.prepare("SELECT id, at, kind, credits, ref_id, refund_of, note, actor FROM credit_entries WHERE app_id = ? AND tenant_id = ? ORDER BY at DESC, id DESC LIMIT 100").bind(app_id, tenant_id),
  ]);
  return {
    months: (months.results as { month: string; allowance: number; used: number | null; from_purchase: number | null; closed: number }[]).map((m) =>
      m.closed
        ? { month: m.month, allowance: m.allowance, used: m.used ?? 0, from_purchase: m.from_purchase ?? 0, closed: true }
        : { month: m.month, allowance: m.allowance, used: now.used, from_purchase: now.from_purchase, closed: false },
    ),
    entries: entries.results as CreditEntry[],
  };
}

/** Every account of one service (or of all with null), from a few grouped queries. Writes nothing but month closings. */
export async function listAccounts(env: Env, app_id: string | null, at: number): Promise<AccountStatus[]> {
  await closePastMonths(env, at, app_id ?? undefined);
  const month = monthKey(at);
  const [start, end] = monthRange(at);
  const only = app_id === null ? "" : " AND app_id = ?";
  const bind = (s: D1PreparedStatement, ...args: unknown[]) => s.bind(...args, ...(app_id === null ? [] : [app_id]));
  const [accounts, settings, rows, used, entries, closed] = await env.DB.batch([
    bind(env.DB.prepare(`SELECT app_id, tenant_id, name, allowance, cap, cap_max FROM accounts WHERE 1 = 1${only}`)),
    bind(env.DB.prepare(`SELECT app_id, allowance, cap, cap_max, multiplier FROM credit_settings WHERE 1 = 1${only}`)),
    bind(env.DB.prepare(`SELECT app_id, tenant_id, allowance AS v FROM account_months WHERE month = ?${only}`), month),
    bind(env.DB.prepare(`SELECT app_id, tenant_id, SUM(credits) AS v FROM usage_ledger WHERE at >= ? AND at < ?${only} GROUP BY app_id, tenant_id`), start, end),
    bind(env.DB.prepare(`SELECT app_id, tenant_id, SUM(credits) AS v FROM credit_entries WHERE 1 = 1${only} GROUP BY app_id, tenant_id`)),
    bind(env.DB.prepare(`SELECT app_id, tenant_id, SUM(from_purchase) AS v FROM account_months WHERE closed = 1${only} GROUP BY app_id, tenant_id`)),
  ]);
  type Sum = { app_id: string; tenant_id: string; v: number };
  const byKey = (r: D1Result) => new Map((r.results as Sum[]).map((x) => [`${x.app_id}\u0000${x.tenant_id}`, Number(x.v)]));
  const [rowOf, usedOf, entriesOf, closedOf] = [byKey(rows), byKey(used), byKey(entries), byKey(closed)];
  const settingsOf = new Map((settings.results as (CreditSettings & { app_id: string })[]).map((s) => [s.app_id, s]));
  return (accounts.results as (AccountRow & { app_id: string; tenant_id: string })[])
    .map((a) => {
      const key = `${a.app_id}\u0000${a.tenant_id}`;
      const s = settingsOf.get(a.app_id) ?? FALLBACK_SETTINGS;
      return build({
        app_id: a.app_id,
        tenant_id: a.tenant_id,
        name: a.name,
        month,
        allowance: rowOf.get(key) ?? a.allowance ?? s.allowance,
        used: usedOf.get(key) ?? 0,
        entries: entriesOf.get(key) ?? 0,
        closedFromPurchase: closedOf.get(key) ?? 0,
        cap: a.cap ?? s.cap,
        cap_max: a.cap_max ?? s.cap_max,
      });
    })
    .sort((x, y) => (x.app_id === y.app_id ? (x.tenant_id < y.tenant_id ? -1 : x.tenant_id > y.tenant_id ? 1 : 0) : x.app_id < y.app_id ? -1 : 1));
}

// ---------- alerts ----------

export type CreditAlert = "allowance_80" | "allowance_100" | "no_credits" | "cap_80" | "cap_100";

/** Claims the alerts this account has reached this month; returns the heaviest new one. Each fires once a month. */
export async function claimCreditAlert(env: Env, s: AccountStatus, at: number): Promise<CreditAlert | null> {
  const reached: [CreditAlert, boolean][] = [
    ["cap_100", s.state === "stopped_cap"],
    ["no_credits", s.state === "stopped_no_credits"],
    ["cap_80", s.used >= s.cap * 0.8],
    ["allowance_100", s.allowance > 0 && s.used >= s.allowance && s.purchased > 0],
    ["allowance_80", s.allowance > 0 && s.used >= s.allowance * 0.8],
  ];
  let newest: CreditAlert | null = null;
  for (const [kind, yes] of reached) {
    if (!yes) continue;
    const r = await env.DB.prepare("INSERT OR IGNORE INTO credit_alerts (app_id, tenant_id, month, kind, at) VALUES (?, ?, ?, ?, ?)")
      .bind(s.app_id, s.tenant_id, s.month, kind, at)
      .run();
    if (r.meta.changes > 0 && newest === null) newest = kind; // the list is heaviest first
  }
  return newest;
}
