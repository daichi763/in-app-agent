import type { Guide, GuideSet, Target } from "../src/guides";
import type { Manifest } from "../src/contract";
import type { RunDef } from "../src/runs";

const ids = { type: "array", items: { type: "string" }, minItems: 1 };

/** A manifest shaped like the shift-note mock's. */
export const M: Manifest = {
  app_id: "shiftnote",
  name: "シフトノート",
  version: "2026-12-15.1",
  description: "勤怠・シフト管理SaaS。",
  pages: [
    { id: "dashboard", name: "ダッシュボード", description: "本日の状況" },
    { id: "attendance", name: "勤怠", description: "打刻と修正" },
    { id: "shifts", name: "シフト", description: "シフト表" },
    { id: "reports", name: "日報", description: "日報の一覧" },
    { id: "employees", name: "従業員", description: "従業員の一覧" },
  ],
  glossary: [{ term: "打刻修正", meaning: "打刻の時刻を直す申請" }],
  reads: [
    { name: "get_time_corrections", description: "打刻修正の申請", params: { type: "object", properties: {} }, max_rows: 20 },
    { name: "get_shifts", description: "シフト", params: { type: "object", properties: { date: { type: "string" } } }, max_rows: 20 },
  ],
  actions: [
    { name: "approve_time_corrections", description: "打刻修正を承認する", params: { type: "object", required: ["record_ids"], properties: { record_ids: ids }, additionalProperties: false } },
    { name: "send_report_reminders", description: "日報の未提出者にリマインドを送る", params: { type: "object", required: ["employee_ids"], properties: { employee_ids: ids }, additionalProperties: false } },
  ],
  admin_roles: ["manager"],
  budget_upgrade_url: "https://app.test/billing",
};

/** The demo app's guides as a GuideSet (what loadGuideSet offers when all fit). */
export const GUIDES: GuideSet = (() => {
  const t = (id: string, page: string, label: string, description: string, kind: "one" | "scope", locator: Target["locator"]): Target => ({ id, page, label, description, kind, locator });
  const targets = [
    t("attendance.approve", "attendance", "承認ボタン", "打刻修正の申請の行にある承認ボタン", "scope", { role: "button", name: "承認", near: "打刻修正" }),
    t("attendance.list", "attendance", "申請の一覧", "打刻修正の申請の表", "one", { css: "#view table", near: "打刻修正" }),
    t("employees.search", "employees", "従業員の検索欄", "従業員の一覧の上にある検索欄", "one", { role: "textbox", name: "従業員を検索" }),
  ];
  const g = (id: string, title: string, phrases: string[], steps: Guide["steps"], related_action?: string): Guide => ({
    id, title, phrases, steps, pages: [...new Set(steps.map((s) => s.page))], status: "approved", verified_version: M.version, status_at: 0, updated_at: 0,
    ...(related_action ? { related_action } : {}),
  });
  return {
    guides: [
      g("approve_corrections", "打刻修正を承認する", ["打刻の申請を通したい", "打刻修正の承認のしかた"], [
        { page: "attendance", target: "attendance.approve", say: "承認したい行の［承認］を押します", advance: "click" },
        { page: "attendance", target: "attendance.list", say: "状態が「承認済み」になれば完了です", advance: "next" },
      ], "approve_time_corrections"),
      g("search_employee", "従業員を探す", ["従業員を検索したい", "スタッフを見つけたい"], [
        { page: "employees", target: "employees.search", say: "ここに名前を入れると絞り込めます", advance: "next" },
      ]),
    ],
    targets: new Map(targets.map((x) => [x.id, x])),
  };
})();

// ---------- 代わりに操作 ----------

/** The same app, once it lets Mimo operate its screens, with a page for notices. */
export const M_RUN: Manifest = {
  ...M,
  allow_run: true,
  pages: [...M.pages, { id: "notices", name: "お知らせ", description: "お知らせの一覧" }],
};

const runTarget = (id: string, page: string, label: string, locator: Target["locator"], kind: Target["kind"] = "one"): Target => ({ id, page, label, description: "", kind, locator });

/** Changes nothing: three fields and a download. */
export const EXPORT: RunDef = {
  guide_id: "export_reports",
  steps: [
    { page: "reports", target: "reports.from", say: "期間のはじめを入れます", do: "fill", param: "from" },
    { page: "reports", target: "reports.to", say: "期間のおわりを入れます", do: "fill", param: "to" },
    { page: "reports", target: "reports.dept", say: "部署を選びます", do: "select", param: "dept" },
    { page: "reports", target: "reports.csv", say: "［CSV を書き出す］を押します", do: "click" },
  ],
  params: [
    { name: "from", label: "期間のはじめ", kind: "date", required: true, ask: "いつからの日報にしますか？" },
    { name: "to", label: "期間のおわり", kind: "date", required: true, ask: "いつまでの日報にしますか？" },
    { name: "dept", label: "部署", kind: "choice", required: false, ask: "どの部署にしますか？" },
  ],
  targets: [
    runTarget("reports.from", "reports", "期間のはじめの欄", { role: "date", name: "期間のはじめ" }),
    runTarget("reports.to", "reports", "期間のおわりの欄", { role: "date", name: "期間のおわり" }),
    runTarget("reports.dept", "reports", "部署の欄", { role: "combobox", name: "部署" }),
    runTarget("reports.csv", "reports", "CSV を書き出すボタン", { role: "button", name: "CSV を書き出す" }),
  ],
  effect: "view",
  download: true,
  verified_version: M.version,
};

/** The last press saves: a dialog, a line and a long text. */
export const NOTICE: RunDef = {
  guide_id: "create_notice",
  steps: [
    { page: "notices", target: "notices.create", say: "［お知らせを作る］を押します", do: "click" },
    { page: "notices", target: "notices.title", say: "題名を入れます", do: "fill", param: "title" },
    { page: "notices", target: "notices.body", say: "本文を入れます", do: "fill", param: "body" },
    { page: "notices", target: "notices.save", say: "［保存する］を押します", do: "click" },
  ],
  params: [
    { name: "title", label: "題名", kind: "text", required: true, ask: "お知らせの題名は何にしますか？" },
    { name: "body", label: "本文", kind: "text", required: true, ask: "本文に何を書きますか？", long: true },
  ],
  targets: [
    runTarget("notices.create", "notices", "お知らせを作るボタン", { role: "button", name: "お知らせを作る" }),
    runTarget("notices.title", "notices", "題名の欄", { role: "textbox", name: "題名" }),
    runTarget("notices.body", "notices", "本文の欄", { role: "textbox", name: "本文" }),
    runTarget("notices.save", "notices", "保存するボタン", { role: "button", name: "保存する" }),
  ],
  effect: "change",
  download: false,
  verified_version: M.version,
};

/** GUIDES plus three guides, two of which Mimo may do for the user. Deleting stays guidance only. */
export const GUIDES_WITH_RUNS: GuideSet = (() => {
  const g = (id: string, title: string, phrases: string[], page: string, target: string, say: string): Guide => ({
    id, title, phrases, pages: [page], steps: [{ page, target, say, advance: "click" }], status: "approved", verified_version: M.version, status_at: 0, updated_at: 0,
  });
  const remove = runTarget("notices.delete", "notices", "削除ボタン", { role: "button", name: "削除" }, "scope");
  const targets = new Map(GUIDES.targets);
  for (const t of [EXPORT.targets[3], NOTICE.targets[0], remove]) targets.set(t.id, t);
  return {
    guides: [
      ...GUIDES.guides,
      g("create_notice", "お知らせを作る", ["お知らせを出したい"], "notices", "notices.create", "［お知らせを作る］を押します"),
      g("delete_notice", "お知らせを削除する", ["お知らせを消したい"], "notices", "notices.delete", "消したい行の［削除］を押します"),
      g("export_reports", "日報を CSV で書き出す", ["日報を CSV で出したい"], "reports", "reports.csv", "［CSV を書き出す］を押します"),
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    targets,
    runs: new Map([[NOTICE.guide_id, NOTICE], [EXPORT.guide_id, EXPORT]]),
  };
})();

/** Puts the guides and runs of GUIDES_WITH_RUNS into D1: approved, allowed and checked on this version. */
export async function seedRuns(db: D1Database, version: string): Promise<void> {
  const guides = GUIDES_WITH_RUNS.guides.filter((g) => ["create_notice", "delete_notice", "export_reports"].includes(g.id));
  const used = new Set(guides.flatMap((g) => g.steps.map((s) => s.target)));
  await db.batch([
    ...[...GUIDES_WITH_RUNS.targets.values()].filter((t) => used.has(t.id)).map((t) =>
      db.prepare("INSERT OR REPLACE INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', ?, ?, ?, '', ?, ?)")
        .bind(t.id, t.page, t.label, t.kind, JSON.stringify(t.locator))),
    ...guides.map((g) =>
      db.prepare(
        `INSERT OR REPLACE INTO guides (app_id, id, title, phrases, steps, pages, status, verified_version, status_at, updated_at)
         VALUES ('shiftnote', ?, ?, ?, ?, ?, 'approved', ?, 1, 1)`,
      ).bind(g.id, g.title, JSON.stringify(g.phrases), JSON.stringify(g.steps), JSON.stringify(g.pages), version)),
    ...[NOTICE, EXPORT].map((r) =>
      db.prepare(
        `INSERT OR REPLACE INTO guide_runs (app_id, guide_id, steps, params, targets, effect, download, verified_version, allowed, updated_at)
         VALUES ('shiftnote', ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
      ).bind(r.guide_id, JSON.stringify(r.steps), JSON.stringify(r.params), JSON.stringify(r.targets), r.effect, r.download ? 1 : 0, version)),
  ]);
}
