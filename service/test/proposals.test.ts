import { beforeEach, describe, expect, it } from "vitest";
import type { AttentionList } from "../src/contract";
import {
  declineProposal, factsKey, nextWake, openProposals, registerProposals, snoozeProposal, SNOOZE_MS, toClient, validateProposals,
  visibleProposals, withoutSetAside, type ProposalStore,
} from "../src/proposals";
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

it("a card that only says 見送る is refused (every card has 「後で」「断る」), and dismiss is not offered", () => {
  const r = validateProposals(one({ action: "dismiss" }), M);
  expect(r.ok).toBe(false);
  expect(!r.ok && r.errors.join()).toContain("見送りの選択肢は付けず");
  const bad = validateProposals(one({ action: "nope" }), M);
  expect(!bad.ok && bad.errors.join()).toContain("使えるのは approve_time_corrections, send_report_reminders, open_page です");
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
    Object.assign(store.proposals.get("p1")!, { status: "done", closedAtLogin: 1 });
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
  Object.assign(store.proposals.get("p1")!, { status: "done", closedAtLogin: 1 });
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
  const full = registerProposals(store, [{ ...okList[0], title: "三択", options: [...okList[0].options, { label: "詳細", action: "open_page", page: "reports" }] }], 2, { guideFor });
  expect(full.cards[0].options).toHaveLength(3); // no room
  const none = registerProposals(store, [{ ...okList[0], title: "手順なし" }], 3, { guideFor: () => undefined });
  expect(none.cards[0].options.map((x) => x.action)).toEqual(["send_report_reminders", "open_page"]);
  // open_page and dismiss never look for a guide
  const nav = registerProposals(store, [{ title: "画面だけ", summary: "s", priority: "low", options: [{ label: "開く", action: "open_page", page: "reports" }] }], 4, { guideFor: () => "x" });
  expect(nav.cards[0].options).toHaveLength(1);
});

describe("later and decline", () => {
  const input = (kind = "rep:e1", title = "日報未提出 1名") => ({ title, summary: "s", priority: "low" as const, options: [{ label: "x", action: "open_page", page: "reports" }], kind });
  const card = (store: ProposalStore, kind = "rep:e1") => registerProposals(store, [input(kind)], 1000).cards[0];
  const list = (facts = "鈴木さん"): AttentionList => ({ items: [{ id: "rep:e1", kind: "reports", priority: "low", title: "日報", facts, suggested_actions: [] }], total: 1 });

  it("snoozed cards are hidden until they wake, and nextWake names the time", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const c = card(s);
    snoozeProposal(s.proposals.get(c.id)!, 1000, SNOOZE_MS);
    expect(SNOOZE_MS).toBe(3 * 3_600_000);
    expect(visibleProposals(s, 1000)).toEqual([]);
    expect(openProposals(s)).toHaveLength(1); // still open: it keeps blocking its item
    expect(nextWake(s, 1000)).toBe(1000 + SNOOZE_MS);
    expect(visibleProposals(s, 1000 + SNOOZE_MS).map((p) => p.id)).toEqual([c.id]);
    expect(nextWake(s, 1000 + SNOOZE_MS)).toBeUndefined();
    expect(withoutSetAside(s, list(), 1000)).toEqual({ items: [], total: 0 });
    expect(withoutSetAside(s, list(), 1000 + SNOOZE_MS).items).toHaveLength(1);
  });
  it("a declined item stays hidden while its facts are the same, and comes back once they change", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map(), logins: 1 };
    const c = card(s);
    declineProposal(s, s.proposals.get(c.id)!, "鈴木さん", 2000);
    expect(s.proposals.get(c.id)!).toMatchObject({ status: "dismissed", closedAtLogin: 1 });
    expect(s.declined).toEqual([{ kind: "rep:e1", facts: factsKey("鈴木さん"), at: 2000 }]);
    expect(withoutSetAside(s, list("鈴木さん"), 3000)).toEqual({ items: [], total: 0 });
    expect(registerProposals(s, [input()], 3000).cards).toEqual([]);
    expect(withoutSetAside(s, list("鈴木さん・佐藤さん"), 4000).items.map((i) => i.id)).toEqual(["rep:e1"]);
    expect(card(s)).toBeDefined(); // the same login: a dismissed card no longer blocks its item
    expect(s.declined).toEqual([]); // a new card for the item ends the decline
  });
  it("facts that change and change back (A→B→A) keep the decline, as long as no card was made at B", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    declineProposal(s, s.proposals.get(card(s).id)!, "A", 1);
    expect(withoutSetAside(s, list("B"), 2).items).toHaveLength(1);
    expect(withoutSetAside(s, list("A"), 3).items).toEqual([]);
    expect(registerProposals(s, [input()], 3).cards).toEqual([]);
  });
  it("a user's own request may bring back a declined item", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const c = card(s);
    declineProposal(s, s.proposals.get(c.id)!, "鈴木さん", 2000);
    expect(registerProposals(s, [input()], 3000, { allowClosed: true }).cards).toHaveLength(1);
  });
  it("a decline without facts hides the item whatever its facts", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const c = card(s);
    declineProposal(s, s.proposals.get(c.id)!, undefined, 1);
    expect(s.declined).toEqual([{ kind: "rep:e1", at: 1 }]);
    expect(withoutSetAside(s, list("何でも"), 2).items).toEqual([]);
  });
  it("declining again replaces the item's record", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const p = s.proposals.get(card(s).id)!;
    declineProposal(s, p, "a", 1);
    declineProposal(s, s.proposals.get(card(s, "other").id)!, "c", 2);
    declineProposal(s, p, "b", 3);
    expect(s.declined).toEqual([{ kind: "other", facts: factsKey("c"), at: 2 }, { kind: "rep:e1", facts: factsKey("b"), at: 3 }]);
  });
  it("a card without kind is only closed", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const c = registerProposals(s, [{ ...input(), kind: undefined }], 1).cards[0];
    declineProposal(s, s.proposals.get(c.id)!, "x", 2);
    expect(s.proposals.get(c.id)!.status).toBe("dismissed");
    expect(s.declined ?? []).toEqual([]);
  });
  it("dismiss options never reach a card", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const { cards } = registerProposals(s, [{ title: "t", summary: "s", priority: "low", options: [{ label: "承認する", action: "approve_time_corrections", params: {} }, { label: "見送る", action: "dismiss" }] }], 1);
    expect(cards[0].options.map((x) => x.label)).toEqual(["承認する"]);
    expect(cards[0].options[0].id).toBe(`${cards[0].id}o1`);
  });
  it("a snoozed card without kind hides the item that offers the same job", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const c = registerProposals(s, [{ title: "リマインド", summary: "s", priority: "low", options: [{ label: "送る", action: "send_report_reminders", params: { employee_ids: ["e1"] } }] }], 1).cards[0];
    snoozeProposal(s.proposals.get(c.id)!, 1, SNOOZE_MS);
    const job = (ids: string[]): AttentionList => ({ items: [{ id: "rep:x", kind: "reports", priority: "low", title: "日報", facts: "f", suggested_actions: [{ action: "send_report_reminders", label: "送る", params: { employee_ids: ids } }] }], total: 1 });
    expect(withoutSetAside(s, job(["e1"]), 2).items).toEqual([]);
    expect(withoutSetAside(s, job(["e2"]), 2).items).toHaveLength(1);
    expect(withoutSetAside(s, job(["e1"]), 1 + SNOOZE_MS).items).toHaveLength(1);
  });
  it("declining with an explicit kind records it; with null records nothing", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const a = registerProposals(s, [{ ...input(), kind: undefined }], 1).cards[0];
    declineProposal(s, s.proposals.get(a.id)!, "f", 2, "rep:e1");
    expect(s.declined).toEqual([{ kind: "rep:e1", facts: factsKey("f"), at: 2 }]);
    const b = card(s, "rep:e9");
    declineProposal(s, s.proposals.get(b.id)!, undefined, 3, null);
    expect(s.proposals.get(b.id)!.status).toBe("dismissed");
    expect(s.declined!.map((d) => d.kind)).toEqual(["rep:e1"]);
  });
  it("a user's own request brings a snoozed card back at once", () => {
    const s: ProposalStore = { seq: 0, proposals: new Map() };
    const c = card(s);
    snoozeProposal(s.proposals.get(c.id)!, 1000, SNOOZE_MS);
    expect(registerProposals(s, [input()], 2000).cards).toEqual([]);
    const r = registerProposals(s, [input()], 2000, { allowClosed: true });
    expect(r.cards.map((x) => x.id)).toEqual([c.id]);
    expect(s.proposals.get(c.id)!.snoozedUntil).toBeUndefined();
    expect(visibleProposals(s, 2000).map((p) => p.id)).toEqual([c.id]);
  });
  it("factsKey is 8 hex digits and stable", () => {
    expect(factsKey("a")).toMatch(/^[0-9a-f]{8}$/);
    expect(factsKey("a")).toBe(factsKey("a"));
    expect(factsKey("a")).not.toBe(factsKey("b"));
  });
});
