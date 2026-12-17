import type { Guide, GuideSet, Target } from "../src/guides";
import type { Manifest } from "../src/contract";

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
