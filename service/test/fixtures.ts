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
