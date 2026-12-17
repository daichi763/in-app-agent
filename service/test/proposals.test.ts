import { beforeEach, describe, expect, it } from "vitest";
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
  const { cards: [c] } = registerProposals(store, okList, 1);
  expect(c.id).toBe("p1");
  expect(c.options[0].id).toBe("p1o1");
  expect(c.options[1]).toEqual({ id: "p1o2", label: "一覧を見る", action: "open_page", page: "reports" });
  expect(JSON.stringify(c)).not.toContain("employee_ids");
  const stored = store.proposals.get("p1")!;
  expect(stored).toMatchObject({ status: "open", createdAt: 1 });
  expect(stored.options[0].params).toEqual({ employee_ids: ["e1", "e2"] });
  expect(toClient(stored)).toEqual(c);
  const { cards: [c2] } = registerProposals(store, [{ ...okList[0], kind: "rep:e1,e2" }], 2);
  expect(c2.id).toBe("p2");
  expect(store.proposals.get("p2")!.kind).toBe("rep:e1,e2");
});

it("lists only open proposals", () => {
  const store: ProposalStore = { seq: 0, proposals: new Map() };
  registerProposals(store, [okList[0], { ...okList[0], title: "日報未提出 3名" }], 1);
  store.proposals.get("p1")!.status = "done";
  expect(openProposals(store).map((p) => p.id)).toEqual(["p2"]);
});

it("shows free text the user would send (not ids) on the option before it is pressed", () => {
  const store: ProposalStore = { seq: 0, proposals: new Map() };
  const { cards: [c] } = registerProposals(store, [{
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

describe("duplicates", () => {
  const base = okList[0];
  const aiShape = okList[0];
  let store: ProposalStore;
  beforeEach(() => {
    store = { seq: 0, proposals: new Map() };
  });

  it("skips a proposal whose source_id is already open", () => {
    registerProposals(store, [{ ...base, kind: "gap:s1:e6" }], 1);
    const r = registerProposals(store, [{ ...base, title: "別の題名", kind: "gap:s1:e6" }], 2);
    expect(r.cards).toEqual([]);
    expect(r.skipped).toEqual(["別の題名"]);
    expect(store.proposals.size).toBe(1);
  });
  it("dedupes within one call", () => {
    const r = registerProposals(store, [{ ...base, kind: "k1" }, { ...base, title: "二枚目", kind: "k1" }], 1);
    expect(r.cards.map((c) => c.id)).toEqual(["p1"]);
    expect(r.skipped).toEqual(["二枚目"]);
  });
  it("without source_id, skips the same title while it is open", () => {
    registerProposals(store, [base], 1);
    expect(registerProposals(store, [base], 2).cards).toEqual([]);
    store.proposals.get("p1")!.status = "done";
    expect(registerProposals(store, [base], 3).cards).toHaveLength(1); // closed: the same title may come back
  });
  it("blocks a closed source_id until the next login", () => {
    store.logins = 1;
    registerProposals(store, [{ ...base, kind: "k1" }], 11);
    Object.assign(store.proposals.get("p1")!, { status: "dismissed", closedAtLogin: 1 });
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 13).cards).toEqual([]);
    store.logins = 2;
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 21).cards).toHaveLength(1);
  });
  it("old rooms count as login 0", () => {
    registerProposals(store, [{ ...base, kind: "k1" }], 5);
    store.proposals.get("p1")!.status = "done"; // no closedAtLogin, no logins
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 6).cards).toEqual([]);
    store.logins = 1;
    expect(registerProposals(store, [{ ...base, kind: "k1" }], 7).cards).toHaveLength(1);
  });
  it("reads source_id from the AI's input", () => {
    const r = validateProposals({ proposals: [{ ...aiShape, source_id: "gap:s1:e6" }] }, M);
    expect(r.ok && r.proposals[0].kind).toBe("gap:s1:e6");
    const bad = validateProposals({ proposals: [{ ...aiShape, source_id: "x".repeat(101) }] }, M);
    expect(bad.ok).toBe(false);
    expect(validateProposals({ proposals: [{ ...aiShape, source_id: 3 }] }, M).ok).toBe(false);
  });
});

it("a user's own request may bring back a card closed in this login (allowClosed), but never a second open one", () => {
  const store: ProposalStore = { seq: 0, proposals: new Map(), logins: 1 };
  const base = { ...okList[0], kind: "k1" };
  registerProposals(store, [base], 1);
  Object.assign(store.proposals.get("p1")!, { status: "dismissed", closedAtLogin: 1 });
  expect(registerProposals(store, [base], 2).cards).toEqual([]);
  expect(registerProposals(store, [base], 3, { allowClosed: true }).cards).toHaveLength(1);
  expect(registerProposals(store, [base], 4, { allowClosed: true }).cards).toEqual([]);
});

it("adds 「自分で操作する」 when a guide covers one of the actions and there is room", () => {
  const store: ProposalStore = { seq: 0, proposals: new Map() };
  const guideFor = (a: string) => (a === "send_report_reminders" ? "send_reminder" : undefined);
  const { cards: [c] } = registerProposals(store, okList, 1, { guideFor }); // 2 options
  expect(c.options.at(-1)).toEqual({ id: "p1o3", label: "自分で操作する", action: "guide" });
  expect(store.proposals.get("p1")!.options.at(-1)!.guide).toBe("send_reminder");
  const full = registerProposals(store, [{ ...okList[0], title: "三択", options: [...okList[0].options, { label: "見送る", action: "dismiss" }] }], 2, { guideFor });
  expect(full.cards[0].options).toHaveLength(3); // no room
  const none = registerProposals(store, [{ ...okList[0], title: "手順なし" }], 3, { guideFor: () => undefined });
  expect(none.cards[0].options.map((x) => x.action)).toEqual(["send_report_reminders", "open_page"]);
  // open_page and dismiss never look for a guide
  const nav = registerProposals(store, [{ title: "画面だけ", summary: "s", priority: "low", options: [{ label: "開く", action: "open_page", page: "reports" }] }], 4, { guideFor: () => "x" });
  expect(nav.cards[0].options).toHaveLength(1);
});
