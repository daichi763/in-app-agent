// エージェントが提示した「提案カード」をサーバー側で保持する。
// ブラウザからは proposal_id と option_id だけを受け取り、実行内容はここから引く
// （ブラウザ側で操作内容を書き換えられないようにするため）。
import { z } from "zod";

export const ACTIONS = [
  "approve_time_corrections",
  "reject_time_corrections",
  "contact_shift_candidates",
  "send_report_reminders",
  "send_notice",
  "open_page",
  "dismiss",
];
export const PAGES = ["dashboard", "attendance", "shifts", "reports", "employees"];

const Option = z
  .object({
    label: z.string().min(1).max(20),
    action: z.enum(ACTIONS),
    record_ids: z.array(z.string()).optional(),
    employee_ids: z.array(z.string()).optional(),
    shift_id: z.string().optional(),
    page: z.enum(PAGES).optional(),
    message: z.string().max(200).optional(),
  })
  .superRefine((o, ctx) => {
    const need = (cond, msg) => !cond && ctx.addIssue({ code: "custom", message: `${o.label}: ${msg}` });
    if (o.action === "approve_time_corrections" || o.action === "reject_time_corrections")
      need(o.record_ids?.length, "record_ids が必要です");
    if (o.action === "contact_shift_candidates") {
      need(o.shift_id, "shift_id が必要です");
      need(o.employee_ids?.length, "employee_ids が必要です");
    }
    if (o.action === "send_report_reminders") need(o.employee_ids?.length, "employee_ids が必要です");
    if (o.action === "send_notice") {
      need(o.employee_ids?.length, "employee_ids が必要です");
      need(o.message, "message が必要です");
    }
    if (o.action === "open_page") need(o.page, "page が必要です");
  });

export const ProposeInput = z.object({
  proposals: z
    .array(
      z.object({
        title: z.string().min(1).max(40),
        summary: z.string().min(1).max(300),
        priority: z.enum(["high", "normal", "low"]),
        options: z.array(Option).min(1).max(3),
      }),
    )
    .min(1)
    .max(5),
});

export function createSession() {
  return { messages: [], proposals: new Map(), seq: 0, busy: false };
}

// 検証済みの提案を登録し、ブラウザに送る形に変換する
export function registerProposals(session, proposals) {
  return proposals.map((p) => {
    const id = `p${++session.seq}`;
    const options = p.options.map((o, i) => ({ ...o, id: `${id}o${i + 1}` }));
    const stored = { ...p, id, options, status: "open" };
    session.proposals.set(id, stored);
    return toClient(stored);
  });
}

export function toClient(p) {
  return {
    id: p.id,
    title: p.title,
    summary: p.summary,
    priority: p.priority,
    options: p.options.map((o) => ({ id: o.id, label: o.label, action: o.action, page: o.page })),
  };
}

export function openProposals(session) {
  return [...session.proposals.values()].filter((p) => p.status === "open");
}
