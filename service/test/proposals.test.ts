import { expect, it } from "vitest";
import { openProposals, registerProposals, toClient, validateProposals, type ProposalStore } from "../src/proposals";
import { M } from "./fixtures";

const o = { label: "承認する", action: "approve_time_corrections", params: { record_ids: ["tc1"] } };
const one = (opt: Record<string, unknown>) => ({ proposals: [{ title: "t", summary: "s", priority: "high", options: [{ label: "x", ...opt }] }] });
const okList = [
  { title: "日報未提出 2名", summary: "佐藤さん・鈴木さん", priority: "low" as const, options: [{ label: "リマインドを送る", action: "send_report_reminders", params: { employee_ids: ["e1", "e2"] } }, { label: "一覧を見る", action: "open_page", page: "reports" }] },
];

it("accepts a valid list and keeps params and page", () => {
  const r = validateProposals({ proposals: okList }, M);
  expect(r).toEqual({ ok: true, proposals: okList });
});

it("rejects 4 options, unknown action, bad params and unknown page", () => {
  const r = validateProposals({ proposals: [{ title: "t", summary: "s", priority: "high", options: [o, o, o, o] }] }, M);
  expect(r.ok).toBe(false);
  expect(validateProposals(one({ action: "delete_all" }), M).ok).toBe(false);
  expect(validateProposals(one({ action: "send_report_reminders", params: { employee_ids: "e1" } }), M).ok).toBe(false);
  expect(validateProposals(one({ action: "send_report_reminders" }), M).ok).toBe(false);
  expect(validateProposals(one({ action: "open_page", page: "nowhere" }), M).ok).toBe(false);
  expect(validateProposals(one({ action: "open_page" }), M).ok).toBe(false);
});

it("enforces counts and lengths", () => {
  const base = okList[0];
  expect(validateProposals({ proposals: [] }, M).ok).toBe(false);
  expect(validateProposals({ proposals: Array(6).fill(base) }, M).ok).toBe(false);
  expect(validateProposals({ proposals: [{ ...base, title: "あ".repeat(41) }] }, M).ok).toBe(false);
  expect(validateProposals({ proposals: [{ ...base, summary: "あ".repeat(301) }] }, M).ok).toBe(false);
  expect(validateProposals({ proposals: [{ ...base, priority: "urgent" }] }, M).ok).toBe(false);
  expect(validateProposals(one({ action: "dismiss", label: "あ".repeat(21) }), M).ok).toBe(false);
  expect(validateProposals("nope", M).ok).toBe(false);
});

it("explains what is wrong so the model can fix it", () => {
  const r = validateProposals(one({ action: "send_report_reminders", params: { employee_ids: "e1" } }), M);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors.join("\n")).toContain("send_report_reminders");
});

it("registers ids and hides params from the client", () => {
  const store: ProposalStore = { seq: 0, proposals: new Map() };
  const [c] = registerProposals(store, okList, 1);
  expect(c.id).toBe("p1");
  expect(c.options[0].id).toBe("p1o1");
  expect(c.options[1]).toEqual({ id: "p1o2", label: "一覧を見る", action: "open_page", page: "reports" });
  expect(JSON.stringify(c)).not.toContain("employee_ids");
  const stored = store.proposals.get("p1")!;
  expect(stored).toMatchObject({ status: "open", createdAt: 1 });
  expect(stored.options[0].params).toEqual({ employee_ids: ["e1", "e2"] });
  expect(toClient(stored)).toEqual(c);
  const [c2] = registerProposals(store, [{ ...okList[0], kind: "rep:e1,e2" }], 2);
  expect(c2.id).toBe("p2");
  expect(store.proposals.get("p2")!.kind).toBe("rep:e1,e2");
});

it("lists only open proposals", () => {
  const store: ProposalStore = { seq: 0, proposals: new Map() };
  registerProposals(store, [...okList, ...okList], 1);
  store.proposals.get("p1")!.status = "done";
  expect(openProposals(store).map((p) => p.id)).toEqual(["p2"]);
});

it("shows free text the user would send (not ids) on the option before it is pressed", () => {
  const store: ProposalStore = { seq: 0, proposals: new Map() };
  const [c] = registerProposals(store, [{
    title: "残業の連絡", summary: "中村さんの残業", priority: "normal",
    options: [
      { label: "本人に連絡する", action: "send_notice", params: { employee_ids: ["e8"], message: "月末までは定時での退勤をお願いします。" } },
      { label: "承認する", action: "approve_time_corrections", params: { record_ids: ["tc1"], shift_id: "s1" } },
    ],
  }], 1);
  expect(c.options[0].detail).toBe("月末までは定時での退勤をお願いします。");
  expect(c.options[1].detail).toBeUndefined();
  expect(JSON.stringify(c)).not.toContain("e8");
});
