// ミモの窓口（/mimo/*）。設計書 6 章の形でモックの業務データを出す。
// 自由記述の欄（欠勤や修正の理由、メモ、候補の理由）はここで外し、ミモには渡さない。
import * as store from "./store.mjs";
import { HELP_ARTICLES, SERVICE_NAME } from "./knowledge.mjs";
import { verifyPassport, PassportError } from "./passport.mjs";

export const APP_ID = "shiftnote";
export const TENANT_ID = "demo";
/** 学習用アカウント。デモと同じ架空のデータを見る、個人情報のない会社。 */
export const LEARN = {
  tenant_id: "learn",
  user_id: "learner",
  name: "学習用",
  login_id: process.env.LEARN_ID || "learner@example.com",
  password: process.env.LEARN_PASSWORD || "learn-pass",
};
const MAX_ROWS = 20;

const ids = { type: "array", items: { type: "string", maxLength: 50 }, minItems: 1, maxItems: 50 };
const empty = { type: "object", properties: {}, additionalProperties: false };

export const MANIFEST = {
  app_id: APP_ID,
  name: SERVICE_NAME,
  version: "2026-12-25.1",
  allow_run: true, // 利用者が承認したら、ミモが画面を代わりに操作してよい
  description: "勤怠・シフト管理SaaS。店舗マネージャーが打刻修正の承認、シフトの欠員対応、日報の確認、残業・有給の管理を行う管理画面。",
  pages: [
    { id: "dashboard", path: "#dashboard", name: "ダッシュボード", description: "本日の承認待ち・欠員・日報未提出の件数と、最近のアクティビティ" },
    { id: "attendance", path: "#attendance", name: "勤怠", description: "打刻修正の申請の一覧と状態" },
    { id: "shifts", path: "#shifts", name: "シフト", description: "明日（12/16）のシフト表と欠員" },
    { id: "reports", path: "#reports", name: "日報", description: "本日の日報の提出状況。期間と部署を選んで CSV を書き出せる" },
    { id: "notices", path: "#notices", name: "お知らせ", description: "お知らせの一覧。新しく作る・削除する" },
    { id: "employees", path: "#employees", name: "従業員", description: "従業員の一覧（雇用形態・スキル）" },
  ],
  glossary: [
    { term: "打刻修正", meaning: "従業員が出勤・退勤・休憩の打刻時刻を直す申請。管理者の承認で確定する" },
    { term: "欠員", meaning: "シフト枠の必要人数に対して担当者が足りないこと" },
    { term: "リマインド", meaning: "日報の未提出者に送る催促の通知" },
    { term: "月次締め", meaning: "毎月末日の翌3営業日。締めた月の打刻修正は締め解除しないと承認できない" },
  ],
  reads: [
    {
      name: "get_time_corrections",
      description: "打刻修正の申請（従業員名・日付・種別・修正前後の時刻・差分・状態）。理由の本文は含まない。",
      params: { type: "object", properties: { status: { type: "string", enum: ["pending", "approved", "rejected", "all"] } }, additionalProperties: false },
      max_rows: MAX_ROWS,
    },
    {
      name: "get_shifts",
      description: "シフト枠（日付・枠名・時間・必要人数・担当者・欠勤した人・候補者・連絡済みの人）。",
      params: { type: "object", properties: { date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } }, additionalProperties: false },
      max_rows: MAX_ROWS,
    },
    { name: "get_daily_reports", description: "本日の日報の提出状況（従業員ごとの提出済み・リマインド済み）。", params: empty, max_rows: MAX_ROWS },
    { name: "get_overtime", description: "今月の残業時間・上限・今月の残りシフト回数。", params: empty, max_rows: MAX_ROWS },
    { name: "get_paid_leave", description: "失効が近い有給休暇の日数と失効日。", params: empty, max_rows: MAX_ROWS },
    { name: "get_employees", description: "従業員の一覧（氏名・雇用形態・スキル）。", params: empty, max_rows: MAX_ROWS },
  ],
  actions: [
    {
      name: "approve_time_corrections",
      description: "打刻修正を承認する。勤怠データが修正後の時刻で確定する。",
      params: { type: "object", required: ["record_ids"], properties: { record_ids: ids }, additionalProperties: false },
      button_label_hint: "承認する",
    },
    {
      name: "reject_time_corrections",
      description: "打刻修正を却下する。申請者に却下が通知される。",
      params: { type: "object", required: ["record_ids"], properties: { record_ids: ids }, additionalProperties: false },
      button_label_hint: "却下する",
    },
    {
      name: "contact_shift_candidates",
      description: "シフトの欠員について、候補者に勤務依頼を送る。承諾した人から順にシフトに入る。",
      params: {
        type: "object",
        required: ["shift_id", "employee_ids"],
        properties: { shift_id: { type: "string", maxLength: 50 }, employee_ids: ids },
        additionalProperties: false,
      },
      button_label_hint: "候補者に連絡する",
    },
    {
      name: "send_report_reminders",
      description: "日報の未提出者にリマインドを送る。",
      params: { type: "object", required: ["employee_ids"], properties: { employee_ids: ids }, additionalProperties: false },
      button_label_hint: "リマインドを送る",
    },
    {
      name: "send_notice",
      description: "従業員にお知らせ（短い文）を送る。",
      params: {
        type: "object",
        required: ["employee_ids", "message"],
        properties: { employee_ids: ids, message: { type: "string", minLength: 1, maxLength: 200 } },
        additionalProperties: false,
      },
      button_label_hint: "本人に連絡する",
    },
  ],
  admin_roles: ["manager"],
};

const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const san = (names) => names.map((n) => `${n}さん`).join("・");
const RANK = { high: 0, normal: 1, low: 2 };

/** What needs the manager now, most urgent first. Mirrors the prototype's buildProposals. */
export function attention() {
  const items = [];
  const employees = store.readers.get_employees();
  const nameOf = (id) => employees.find((e) => e.id === id)?.name ?? id;

  for (const s of store.readers.get_shifts({})) {
    const short = s.required - s.assigned.length;
    if (short <= 0 || s.contacted.length) continue;
    const who = s.absentEmployeeId ? `${nameOf(s.absentEmployeeId)}さんから欠勤連絡。` : "";
    items.push({
      id: `gap:${s.id}:${s.absentEmployeeId ?? "-"}`,
      kind: "shift_gap",
      priority: "high",
      title: `${md(s.date)} ${s.name}に欠員 ${short}名`,
      facts: `${who}${md(s.date)} ${s.name}（${s.start}〜${s.end}）が${short}名不足しています。候補: ${san(s.candidates.map((c) => c.name)) || "なし"}`,
      suggested_actions: [
        ...(s.candidates.length
          ? [{ action: "contact_shift_candidates", label: "候補者に連絡する", params: { shift_id: s.id, employee_ids: s.candidates.map((c) => c.employeeId) } }]
          : []),
        { action: "open_page", label: "シフト画面を開く", params: { page: "shifts" } },
      ],
      page: "shifts",
    });
  }

  const tc = store.readers.get_time_corrections({ status: "pending" });
  if (tc.length) {
    items.push({
      id: `tc:${tc.map((t) => t.id).join(",")}`,
      kind: "time_corrections",
      priority: "normal",
      title: `打刻修正の承認待ち ${tc.length}件`,
      facts: tc.map((t) => `${t.employeeName}さん ${md(t.date)} ${t.kind} ${t.from}→${t.to}（${t.diffMinutes}分）`).join("、"),
      suggested_actions: [
        { action: "approve_time_corrections", label: "承認する", params: { record_ids: tc.map((t) => t.id) } },
        { action: "reject_time_corrections", label: "却下する", params: { record_ids: tc.map((t) => t.id) } },
        { action: "open_page", label: "詳細を見る", params: { page: "attendance" } },
      ],
      page: "attendance",
    });
  }

  for (const o of store.readers.get_overtime()) {
    if (o.monthHours < 38) continue;
    const level = o.monthHours >= 42 ? "high" : "normal";
    items.push({
      id: `ot:${o.employeeId}:${level}`,
      kind: "overtime",
      priority: level,
      title: `${o.name}さんの残業が上限に接近`,
      facts: `今月の残業が${o.monthHours}時間です（上限${o.limitHours}時間）。残りのシフトは${o.remainingShiftsThisMonth}回あります。`,
      suggested_actions: [
        {
          action: "send_notice",
          label: "本人に連絡する",
          params: { employee_ids: [o.employeeId], message: "今月の残業時間が上限に近づいています。月末までは定時での退勤をお願いします。" },
        },
        { action: "open_page", label: "勤怠画面を開く", params: { page: "attendance" } },
      ],
      page: "attendance",
    });
  }

  const missing = store.readers.get_daily_reports().rows.filter((r) => !r.submitted && !r.reminded);
  if (missing.length) {
    items.push({
      id: `rep:${missing.map((m) => m.employeeId).join(",")}`,
      kind: "daily_reports",
      priority: "low",
      title: `日報未提出 ${missing.length}名`,
      facts: `${san(missing.map((m) => m.name))}の本日の日報が未提出です。`,
      suggested_actions: [
        { action: "send_report_reminders", label: "リマインドを送る", params: { employee_ids: missing.map((m) => m.employeeId) } },
        { action: "open_page", label: "一覧を見る", params: { page: "reports" } },
      ],
      page: "reports",
    });
  }

  items.sort((a, b) => RANK[a.priority] - RANK[b.priority]);
  return { items, total: items.length };
}

// Reads: free-text fields are dropped here, never forwarded.
const READS = {
  get_time_corrections: ({ status }) =>
    store.readers.get_time_corrections({ status }).map(({ reason, ...t }) => t),
  get_shifts: ({ date }) =>
    store.readers.get_shifts({ date }).map((s) => ({
      id: s.id,
      date: s.date,
      name: s.name,
      start: s.start,
      end: s.end,
      required: s.required,
      short: Math.max(0, s.required - s.assigned.length),
      assigned: s.assigned.map((id, i) => ({ employeeId: id, name: s.assignedNames[i] })),
      absentEmployeeId: s.absentEmployeeId ?? null,
      candidates: s.candidates.map((c) => ({ employeeId: c.employeeId, name: c.name })),
      contacted: s.contacted,
    })),
  get_daily_reports: () => store.readers.get_daily_reports().rows,
  get_overtime: () => store.readers.get_overtime(),
  get_paid_leave: () => store.readers.get_paid_leave(),
  get_employees: () => store.readers.get_employees().map(({ id, name, role, skills }) => ({ id, name, role, skills })),
};

export function read(name, params) {
  const fn = READS[name];
  if (!fn) return null;
  const rows = fn(params ?? {});
  return { rows: rows.slice(0, MAX_ROWS), total: rows.length };
}

// Params are checked against the manifest's shapes before the store sees them.
const isIds = (v) => Array.isArray(v) && v.length >= 1 && v.length <= 50 && v.every((x) => typeof x === "string" && x.length <= 50);
const CHECK = {
  approve_time_corrections: (p) => isIds(p.record_ids),
  reject_time_corrections: (p) => isIds(p.record_ids),
  contact_shift_candidates: (p) => typeof p.shift_id === "string" && isIds(p.employee_ids),
  send_report_reminders: (p) => isIds(p.employee_ids),
  send_notice: (p) => isIds(p.employee_ids) && typeof p.message === "string" && p.message.length >= 1 && p.message.length <= 200,
};

const done = new Map(); // idempotency_key → result
export function resetActions() {
  done.clear();
}

/** Runs an action once per idempotency key. Returns null when the name or params are wrong. */
export function act(name, params, key) {
  if (!CHECK[name] || !params || typeof params !== "object" || !CHECK[name](params)) return null;
  if (typeof key === "string" && done.has(key)) return done.get(key);
  const { message, ok } = store.executeAction({ ...params, action: name });
  const result = { ok, message };
  if (typeof key === "string") done.set(key, result);
  return result;
}

// Help articles, split on "## Hn title".
export const ARTICLES = HELP_ARTICLES.split(/^## /m)
  .slice(1)
  .map((chunk) => {
    const [head, ...rest] = chunk.split("\n");
    return { id: head.split(" ")[0], title: head.replace(/^H\d+\s+/, "").trim(), body: rest.join("\n").trim() };
  });

const bigrams = (s) => {
  const t = s.replace(/[\s、。・「」（）()?？!！]/g, "");
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
};

export function helpSearch(q) {
  const grams = bigrams(String(q ?? "").slice(0, 200));
  if (!grams.size) return [];
  return ARTICLES.map((a) => {
    let score = 0;
    for (const g of grams) score += (a.title.includes(g) ? 3 : 0) + (a.body.includes(g) ? 1 : 0);
    return { a, score };
  })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, 3)
    .map(({ a }) => ({ title: a.title, body: a.body }));
}

/** Checks the Bearer passport. Returns the passport, or [status, body] to send. */
export function authenticate(req, secret) {
  const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  try {
    const p = verifyPassport(token, secret);
    if (p.app_id !== APP_ID || (p.tenant_id !== TENANT_ID && p.tenant_id !== LEARN.tenant_id)) return [403, { error: "forbidden" }];
    return p;
  } catch (e) {
    if (e instanceof PassportError) return [401, { error: e.code }];
    throw e;
  }
}
