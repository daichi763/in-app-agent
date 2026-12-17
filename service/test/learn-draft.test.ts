import { describe, expect, it } from "vitest";
import type { Driver, Step } from "../src/drivers";
import { draftWithAi, fakeDraft, learnPrompt, LearnError, LEARN_LIMITS, SAVE_DRAFT_TOOL, validateDraft, type Draft } from "../src/learn-draft";
import { M } from "./fixtures";

const DRAFT: Draft = {
  targets: [
    { id: "attendance.approve", page: "attendance", label: "承認ボタン", description: "申請の行の承認ボタン", kind: "scope", locator: { role: "button", name: "承認", near: "打刻修正" } },
    { id: "employees.search", page: "employees", label: "検索欄", description: "", kind: "one", locator: { role: "textbox", name: "従業員を検索" } },
  ],
  guides: [
    {
      id: "approve_corrections", title: "打刻修正を承認する", phrases: ["打刻の申請を通したい"], related_action: "approve_time_corrections",
      steps: [{ page: "attendance", target: "attendance.approve", say: "承認したい行の［承認］を押します", advance: "click" }],
    },
    { id: "search_employee", title: "従業員を探す", phrases: [], related_action: null, steps: [{ page: "employees", target: "employees.search", say: "名前を入れます", advance: "next" }] },
  ],
};
const clone = (): Draft => JSON.parse(JSON.stringify(DRAFT));
const edit = (f: (d: Draft) => void) => {
  const d = clone();
  f(d);
  return d;
};
const ITEM = { role: "button", name: "承認", near: "連絡先 090-1234-5678", mark: null, count: 3, box: { x: 1, y: 2, w: 3, h: 4 } } as const;

it("a well-formed draft passes", () => expect(validateDraft(DRAFT, M)).toEqual(DRAFT));

it.each([
  ["unknown page", edit((d) => (d.targets[0].page = "nope")), /画面/],
  ["step target on another page", edit((d) => (d.guides[0].steps[0].page = "employees")), /場所/],
  ["missing target", edit((d) => (d.guides[0].steps[0].target = "nothing")), /場所/],
  ["title too long", edit((d) => (d.guides[0].title = "あ".repeat(41))), /題名/],
  ["say too long", edit((d) => (d.guides[0].steps[0].say = "あ".repeat(61))), /一言/],
  ["unknown related_action", edit((d) => (d.guides[0].related_action = "delete_all")), /操作/],
  ["locator without a way to find it", edit((d) => (d.targets[0].locator = {})), /見つけ方/],
  ["11 guides", edit((d) => (d.guides = Array.from({ length: 11 }, (_, i) => ({ ...d.guides[1], id: `g${i}` })))), /10/],
  ["duplicate ids", edit((d) => d.guides.push({ ...d.guides[1] })), /重複/],
  ["9 steps", edit((d) => (d.guides[1].steps = Array(9).fill(d.guides[1].steps[0]))), /8/],
  ["a bad id", edit((d) => (d.guides[1].id = "Bad Id")), /id/],
  ["not an object", "nope", /形/],
])("rejects a draft with %s", (_, raw, msg) => {
  const r = validateDraft(raw, M);
  expect(r).toHaveProperty("error");
  expect((r as { error: string }).error).toMatch(msg);
});

it("limits are the plan's", () => expect(LEARN_LIMITS).toEqual({ guides: 10, steps: 8, targets: 40 }));

const step = (over: Partial<Step>): Step => ({ model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5 }, stop: "tool_use", toolUses: [], assistant: [{ role: "assistant", content: "x" }], ...over });
function fakeDriver(replies: Step[]) {
  const calls: { history: unknown[]; tools: unknown[] }[] = [];
  const d: Driver = {
    provider: "anthropic",
    userItem: (text) => ({ role: "user", content: text }),
    userImages: (text, images) => ({ role: "user", content: [...images.map((i) => ({ image: i.data })), { text }] }),
    async call(_m, _s, tools, history) {
      calls.push({ history: [...history], tools });
      const r = replies[calls.length - 1];
      if (!r) throw new Error("network");
      return r;
    },
    toolResults: (rs) => rs.map((r) => ({ result: r })),
    isApiError: () => false,
  };
  return { d, calls };
}
const P = learnPrompt(M, [], [{ page: "attendance", scan: { title: "勤怠", items: [ITEM] }, jpeg: "AAAA" }]);

describe("draftWithAi", () => {
  it("asks once more with the reason, then succeeds", async () => {
    const bad = edit((d) => (d.targets[0].page = "nope"));
    const { d, calls } = fakeDriver([step({ toolUses: [{ id: "c1", name: "save_draft", input: bad }] }), step({ toolUses: [{ id: "c2", name: "save_draft", input: DRAFT }] })]);
    const r = await draftWithAi(d, "claude-opus-5-5", P, M);
    expect(r.draft).toEqual(DRAFT);
    expect(r.usage).toHaveLength(2);
    expect(r.model).toBe("claude-opus-5-5");
    expect(calls[0].tools).toEqual([SAVE_DRAFT_TOOL]);
    expect(JSON.stringify(calls[1].history)).toMatch(/画面/);
  });

  it("gives up after the second bad answer", async () => {
    const { d, calls } = fakeDriver([step({ stop: "end", toolUses: [] }), step({ stop: "end", toolUses: [] })]);
    const e = await draftWithAi(d, "claude-opus-5-5", P, M).catch((x) => x);
    expect(e.spent).toMatchObject({ model: expect.any(String) });
    expect(e.spent.usage).toHaveLength(2);
    expect(e).toBeInstanceOf(LearnError);
    expect(e.code).toBe("draft_invalid");
    expect(calls).toHaveLength(2);
  });
});

it("an error on the retry still carries what the first call cost", async () => {
  const { d } = fakeDriver([step({ stop: "end", toolUses: [] })]);
  const e = await draftWithAi(d, "claude-opus-5-5", P, M).catch((x) => x);
  expect(e.message).toBe("network");
  expect(e.spent.usage).toHaveLength(1);
});

it("learnPrompt sends the scans and shots but no field values or contact details", () => {
  expect(P.images).toEqual([{ mime: "image/jpeg", data: "AAAA" }]);
  expect(P.text).toContain("承認");
  expect(P.text).toContain("勤怠");
  expect(P.text).toContain("approve_time_corrections");
  expect(P.text).not.toContain("090-1234-5678");
  expect(P.system).toMatch(/save_draft/);
});

it("learnPrompt lists the guides and places that already exist, and the set-aside ones as not to make", () => {
  const p = learnPrompt(M, [], [], {
    guides: [
      { id: "approve", title: "打刻修正を承認する", status: "approved" },
      { id: "old", title: "古い手順", status: "disabled" },
    ],
    targets: [{ id: "attendance.approve", page: "attendance", label: "承認ボタン" }],
  });
  expect(p.text).toMatch(/すでにある手順[^\n]*\n- approve: 打刻修正を承認する/);
  expect(p.text).toMatch(/使わないことにした手順[^\n]*\n- old: 古い手順/);
  expect(p.text).not.toMatch(/すでにある手順[^#]*古い手順/);
  expect(p.text).toContain("- attendance.approve（attendance）: 承認ボタン");
  expect(p.system).toMatch(/すでにある手順と同じ作業は、同じ id/);
});

it("fakeDraft checks the draft like the AI's", () => {
  expect(fakeDraft(JSON.stringify(DRAFT), M)).toEqual({ draft: DRAFT, usage: [], model: "fake" });
  expect(() => fakeDraft("{}", M)).toThrow(LearnError);
});
