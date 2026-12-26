import { expect, it } from "vitest";
import { runRulesTurn, type RulesReason } from "../src/agent-rules";
import type { AgentEvent, AttentionItem, AttentionList, Trigger } from "../src/contract";
import { declineProposal, snoozeProposal, SNOOZE_MS, type ProposalStore } from "../src/proposals";
import type { GuideSet } from "../src/guides";
import { GUIDES, GUIDES_WITH_RUNS, M_RUN } from "./fixtures";

const gap: AttentionItem = {
  id: "gap:s1", kind: "shift_gap", priority: "high", title: "12/16 早番に欠員 1名", facts: "伊藤さんから欠勤連絡",
  suggested_actions: [
    { action: "contact_shift_candidates", label: "候補者に連絡する", params: { shift_id: "s1", employee_ids: ["e3"] } },
    { action: "open_page", label: "シフト画面を開く", params: { page: "shifts" } },
  ],
  page: "shifts",
};
const tc: AttentionItem = {
  id: "tc:tc1,tc2", kind: "time_corrections", priority: "normal", title: "打刻修正の承認待ち 2件", facts: "佐藤さん 15分",
  suggested_actions: [
    { action: "approve_time_corrections", label: "承認する", params: { record_ids: ["tc1", "tc2"] } },
    { action: "reject_time_corrections", label: "却下する", params: { record_ids: ["tc1", "tc2"] } },
    { action: "x1", label: "a" }, { action: "x2", label: "b" },
  ],
  page: "attendance",
};
const rep: AttentionItem = { id: "rep:e1", kind: "reports", priority: "low", title: "日報未提出 1名", facts: "鈴木さん", suggested_actions: [{ action: "send_report_reminders", label: "リマインドを送る", params: { employee_ids: ["e1"] } }], page: "reports" };

async function run(trigger: Trigger, items: AttentionItem[], store: ProposalStore, reason: RulesReason = "no_ai", guides?: () => Promise<GuideSet>) {
  const loader = guides && (async () => ({ set: await guides(), manifest: M_RUN }));
  const events: AgentEvent[] = [];
  const list: AttentionList = { items, total: items.length };
  await runRulesTurn({ trigger, userName: "森", attention: async () => list, store, emit: (e) => events.push(e), reason, helpUrl: "https://help.test", typingMs: 0, guides: loader });
  const text = events.filter((e) => e.type === "text").map((e: any) => e.text).join("");
  const cards = events.filter((e) => e.type === "proposals").flatMap((e: any) => e.proposals);
  return { events, text, cards };
}
const newStore = (): ProposalStore => ({ seq: 0, proposals: new Map() });

it("login greets with the count and shows cards with at most 3 options", async () => {
  const store = newStore();
  const r = await run({ kind: "login", page: "dashboard" }, [gap, tc, rep], store);
  expect(r.events[0]).toEqual({ type: "mode", mode: "rules" });
  expect(r.text).toBe("おはようございます、森さん。いま対応が必要なことが3件あります。急ぎのものから順にお見せします。");
  expect(r.cards.map((c: any) => c.title)).toEqual(["12/16 早番に欠員 1名", "打刻修正の承認待ち 2件", "日報未提出 1名"]);
  expect(r.cards.every((c: any) => c.options.length <= 3)).toBe(true);
  expect(r.cards[0].options.map((o: any) => [o.label, o.action, o.page])).toEqual([["候補者に連絡する", "contact_shift_candidates", undefined], ["シフト画面を開く", "open_page", "shifts"]]);
  expect(r.cards[2].options.map((o: any) => [o.label, o.action, o.page])).toEqual([["リマインドを送る", "send_report_reminders", undefined], ["画面を開く", "open_page", "reports"]]);
  expect(store.proposals.get("p1")!.options[0].params).toEqual({ shift_id: "s1", employee_ids: ["e3"] });
  expect(store.proposals.get("p1")!.summary).toBe("伊藤さんから欠勤連絡");
});

it("login twice does not repeat cards that are still open", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [gap, tc], store);
  const again = await run({ kind: "login", page: "dashboard" }, [gap, tc], store);
  expect(again.cards).toEqual([]); // the widget restores open cards from /v1/state
  expect(again.text).toBe("おはようございます、森さん。いま対応が必要なことが2件あります。急ぎのものから順にお見せします。");
  const more = await run({ kind: "login", page: "dashboard" }, [gap, tc, rep], store);
  expect(more.cards.map((c: any) => c.title)).toEqual(["日報未提出 1名"]);
  expect(more.text).toBe("おはようございます、森さん。いま対応が必要なことが3件あります。急ぎのものから順にお見せします。");
});

it("login with nothing to do", async () => {
  const r = await run({ kind: "login", page: "dashboard" }, [], newStore());
  expect(r.text).toBe("おはようございます、森さん。いま対応が必要なことはありません。");
  expect(r.cards).toEqual([]);
});

it("action_result reports the remaining count and the end", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [gap, tc], store);
  store.proposals.get("p1")!.status = "done";
  const r1 = await run({ kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "ok" }, [], store);
  expect(r1.text).toBe("反映しました。残り1件です。");
  store.proposals.get("p2")!.status = "done";
  const r0 = await run({ kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "ok" }, [], store);
  expect(r0.text).toBe("反映しました。対応事項は以上です。お疲れさまでした。");
});

it("external_event shows only new items, else stays silent", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [tc], store);
  store.proposals.get("p1")!.status = "done";
  const quiet = await run({ kind: "external_event", text: "佐藤さんが日報を提出" }, [tc], store);
  expect(quiet.events.map((e) => e.type)).toEqual(["mode", "silent"]);
  const loud = await run({ kind: "external_event", text: "伊藤さんから欠勤連絡" }, [gap, tc], store);
  expect(loud.text).toBe("伊藤さんから欠勤連絡。確認をお願いします。");
  expect(loud.cards.map((c: any) => c.title)).toEqual(["12/16 早番に欠員 1名"]);
});

it("user_message explains there is no AI, that the credits are used up, or that the cap is reached", async () => {
  const r = await run({ kind: "user_message", text: "有給は？" }, [], newStore());
  expect(r.text).toContain("いまはAIに接続していないため、自由な質問にはお答えできません。");
  const b = await run({ kind: "user_message", text: "有給は？" }, [], newStore(), "no_credits");
  expect(b.events[1]).toEqual({ type: "notice", text: "AIのクレジットがなくなりました（込み分は来月1日に戻ります）。" });
  expect(b.text).toContain("AIのクレジットがなくなったため、質問にはお答えできません。");
  expect(b.text).toContain("https://help.test");
  const c = await run({ kind: "user_message", text: "有給は？" }, [], newStore(), "cap");
  expect(c.events[1]).toEqual({ type: "notice", text: "今月のAIの上限に達しました（来月1日に戻ります）。" });
  expect(c.text).toContain("今月のAIの上限に達したため、質問にはお答えできません。");
  expect(c.text).toContain("https://help.test");
});

it("does not repeat an item the AI already turned into a card (same action and params)", async () => {
  const store = newStore();
  // An AI-made card has no kind; its option matches gap's suggested action (keys in another order).
  store.proposals.set("p1", {
    id: "p1", title: "早番の欠員", summary: "伊藤さんが欠勤", priority: "high", status: "open", createdAt: 1,
    options: [{ id: "p1o1", label: "連絡する", action: "contact_shift_candidates", params: { employee_ids: ["e3"], shift_id: "s1" } }],
  });
  store.seq = 1;
  const login = await run({ kind: "login", page: "dashboard" }, [gap, tc], store);
  expect(login.cards.map((c: any) => c.title)).toEqual(["打刻修正の承認待ち 2件"]);
  expect(login.text).toContain("いま対応が必要なことが2件あります");
  store.proposals.get("p1")!.status = "done";
  const event = await run({ kind: "external_event", text: "欠勤連絡" }, [gap], store);
  expect(event.cards).toEqual([]);
});

it("after a result that did not go through, rules do not say 「反映しました」", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [gap, tc], store);
  store.proposals.get("p1")!.status = "done";
  const r1 = await run({ kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "すでに処理済みでした。", ok: false }, [], store);
  expect(r1.text).toBe("確認しました。残り1件です。");
  store.proposals.get("p2")!.status = "done";
  const r0 = await run({ kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "すでに処理済みでした。", ok: false }, [], store);
  expect(r0.text).toBe("確認しました。対応事項は以上です。お疲れさまでした。");
});

it("sends no empty proposals event when every new card is a duplicate", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [tc], store);
  store.proposals.get("p1")!.status = "done"; // closed during this login (store.logins unchanged)
  const again = await run({ kind: "login", page: "dashboard" }, [tc], store);
  expect(again.events.filter((e) => e.type === "proposals")).toEqual([]);
});

const withReminder: GuideSet = {
  guides: [...GUIDES.guides, { ...GUIDES.guides[1], id: "send_reminder", title: "日報のリマインドを送る", phrases: [], related_action: "send_report_reminders" }],
  targets: GUIDES.targets,
};

it("a question that fits a guide starts it, with or without credits", async () => {
  for (const reason of ["no_ai", "no_credits", "cap", "error"] as const) {
    const r = await run({ kind: "user_message", text: "打刻修正はどうやって承認しますか？" }, [], newStore(), reason, async () => GUIDES);
    expect(r.text).toBe("一緒にやりましょう。「打刻修正を承認する」をご案内します。");
    expect(r.events.find((e) => e.type === "guide")).toMatchObject({ guide: { id: "approve_corrections", title: "打刻修正を承認する" } });
  }
});

it("without the AI too, a careful operation opens the guide with why Mimo only shows where", async () => {
  const r = await run({ kind: "user_message", text: "お知らせを削除したい" }, [], newStore(), "no_ai", async () => GUIDES_WITH_RUNS);
  expect(r.events.find((e) => e.type === "guide")).toMatchObject({ guide: { id: "delete_notice", lead: "大切な操作のため、場所のご案内だけします。" } });
});

it("a question that fits no guide gets the usual answer", async () => {
  const r = await run({ kind: "user_message", text: "有給は？" }, [], newStore(), "no_ai", async () => GUIDES);
  expect(r.text).toContain("いまはAIに接続していないため");
  expect(r.events.some((e) => e.type === "guide")).toBe(false);
});

it("login cards get 「自分で操作する」 when a guide covers their action", async () => {
  const r = await run({ kind: "login", page: "dashboard" }, [rep], newStore(), "no_ai", async () => withReminder);
  expect(r.cards[0].options.map((o: any) => [o.label, o.action])).toEqual([["リマインドを送る", "send_report_reminders"], ["画面を開く", "open_page"], ["自分で操作する", "guide"]]);
});

it("guides that cannot be read leave the turn as it was", async () => {
  const r = await run({ kind: "login", page: "dashboard" }, [rep], newStore(), "no_ai", async () => { throw new Error("db down"); });
  expect(r.cards[0].options).toHaveLength(2);
});

it("login neither shows nor counts a declined item", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [rep], store);
  declineProposal(store, store.proposals.get("p1")!, rep.facts, Date.now());
  const r = await run({ kind: "login", page: "dashboard" }, [rep], store);
  expect(r.text).toBe("おはようございます、森さん。いま対応が必要なことはありません。");
  expect(r.cards).toEqual([]);
});

it("login neither shows nor counts a snoozed card until it wakes", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [rep], store);
  snoozeProposal(store.proposals.get("p1")!, Date.now(), SNOOZE_MS);
  const r = await run({ kind: "login", page: "dashboard" }, [rep], store);
  expect(r.text).toBe("おはようございます、森さん。いま対応が必要なことはありません。");
  expect(r.cards).toEqual([]);
  store.proposals.get("p1")!.snoozedUntil = 0;
  const woke = await run({ kind: "login", page: "dashboard" }, [rep], store);
  expect(woke.text).toBe("おはようございます、森さん。いま対応が必要なことが1件あります。急ぎのものから順にお見せします。");
  expect(woke.cards).toEqual([]); // the card itself comes back through /v1/state
});

it("external_event shows a declined item again once its facts change", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [rep], store);
  declineProposal(store, store.proposals.get("p1")!, rep.facts, Date.now());
  const same = await run({ kind: "external_event", text: "日報の締め切り" }, [rep], store);
  expect(same.cards).toEqual([]);
  const changed = await run({ kind: "external_event", text: "日報の締め切り" }, [{ ...rep, facts: "鈴木さん・佐藤さん" }], store);
  expect(changed.cards.map((c: any) => c.title)).toEqual(["日報未提出 1名"]);
});

it("action_result does not count snoozed cards", async () => {
  const store = newStore();
  await run({ kind: "login", page: "dashboard" }, [gap, tc, rep], store);
  snoozeProposal(store.proposals.get("p3")!, Date.now(), SNOOZE_MS);
  store.proposals.get("p1")!.status = "done";
  const r = await run({ kind: "action_result", proposalTitle: "x", optionLabel: "y", result: "z" }, [], store);
  expect(r.text).toBe("反映しました。残り1件です。");
});
