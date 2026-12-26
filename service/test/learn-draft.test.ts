import { describe, expect, it } from "vitest";
import type { Driver, Step } from "../src/drivers";
import { draftWithAi, fakeDraft, learnPrompt, LearnError, LEARN_LIMITS, SAVE_DRAFT_TOOL, saveDraftTool, validateDraft, type Draft } from "../src/learn-draft";
import type { Explored } from "../src/run-draft";
import { EXPORT, M, M_RUN, NOTICE } from "./fixtures";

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

it("learnPrompt ties a guide to a button only when it does the same for the same people", () => {
  expect(P.system).toMatch(/related_action には、[^\n]*相手も結果も同じ[^\n]*似ているだけ[^\n]*null/);
});

it("fakeDraft checks the draft like the AI's", () => {
  expect(fakeDraft(JSON.stringify(DRAFT), M)).toEqual({ draft: DRAFT, usage: [], model: "fake" });
  expect(() => fakeDraft("{}", M)).toThrow(LearnError);
});

// ---------- 代わりに操作 ----------

const BOX = { x: 1, y: 2, w: 3, h: 4 };
const EXPLORED: Explored = {
  notices: [
    {
      press: { role: "button", name: "お知らせを作る", near: "お知らせ" },
      items: [
        { role: "textbox", name: "題名", near: "お知らせを作る", mark: null, count: 1, box: BOX },
        { role: "textbox", name: "本文", near: "連絡先 090-1234-5678", mark: null, count: 1, box: BOX, long: true },
      ],
      shot: "BBBB",
    },
    { press: { role: "button", name: "絞り込み", near: "" }, items: [{ role: "button", name: "適用", near: "", mark: "apply", count: 1, box: BOX }], shot: null },
  ],
};
const SCANS = [{ page: "notices", scan: { title: "お知らせ", items: [{ ...ITEM, name: "題名を探す", long: true as const }] }, jpeg: "AAAA" }];
const RUN = { guide_id: NOTICE.guide_id, steps: NOTICE.steps, params: NOTICE.params.map(({ long: _, ...p }) => p) };
const WITH_RUNS = {
  targets: NOTICE.targets,
  guides: [{ id: "create_notice", title: "お知らせを作る", phrases: [], related_action: null, steps: [{ page: "notices", target: "notices.create", say: "押します", advance: "click" }] }],
  runs: [RUN, { ...RUN, guide_id: "nothing" }],
};

it("an app that did not agree gets the same prompt, tool and draft as before", () => {
  expect(saveDraftTool(M)).toBe(SAVE_DRAFT_TOOL);
  expect(saveDraftTool({ ...M, allow_run: false })).toBe(SAVE_DRAFT_TOOL);
  expect(learnPrompt(M, [], SCANS, undefined, EXPLORED)).toEqual(learnPrompt(M, [], [{ ...SCANS[0], scan: { ...SCANS[0].scan, items: [{ ...ITEM, name: "題名を探す" }] } }]));
  expect(learnPrompt(M, [], []).system).not.toMatch(/代わりに|runs/);
  expect(validateDraft({ ...DRAFT, runs: [RUN] }, M)).toEqual(DRAFT);
});

it("an app that agreed is asked for runs, with more room for places", () => {
  const tool = saveDraftTool(M_RUN);
  const props = tool.input_schema.properties as Record<string, any>;
  expect(tool).toMatchObject({ name: "save_draft", input_schema: { required: ["targets", "guides", "runs"] } });
  expect(props.guides).toEqual((SAVE_DRAFT_TOOL.input_schema.properties as any).guides);
  expect(props.runs.items.required).toEqual(["guide_id", "steps", "params"]);
  expect(props.targets.maxItems).toBe(80);
  const p = learnPrompt(M_RUN, [], []);
  expect(p.system.startsWith(learnPrompt(M, [], []).system)).toBe(true);
  for (const s of ["runs", "押すと出る場所", "利用者ごとに変わる値だけ", "会社ごとに違うもの", "［はい］", "データが変わるかどうかは書かない"]) expect(p.system).toContain(s);
  const many = (n: number) => ({ targets: Array.from({ length: n }, (_, i) => ({ ...EXPORT.targets[0], id: `t${i}` })), guides: [] });
  expect(validateDraft(many(80), M_RUN)).not.toHaveProperty("error");
  expect(validateDraft(many(81), M_RUN)).toHaveProperty("error");
  expect(validateDraft(many(40), M)).not.toHaveProperty("error");
  expect(validateDraft(many(41), M)).toHaveProperty("error");
});

it("lists what each press opened, names only, with the pictures after the pages'", () => {
  const p = learnPrompt(M_RUN, [], SCANS, undefined, EXPLORED);
  const part = p.text.slice(p.text.indexOf("## 押すと出る場所"));
  expect(p.text.indexOf("## 押すと出る場所")).toBeGreaterThan(p.text.indexOf("## 各画面の場所の一覧"));
  expect(part).toMatch(/### 画面 notices で［お知らせを作る］（button・お知らせ）を押したあと（画面写真 2 枚目）\n\[\{"role":"textbox","name":"題名"/);
  expect(part).toMatch(/### 画面 notices で［絞り込み］（button）を押したあと\n/);
  expect(part).toContain('"long":true');
  expect(part).toContain('"mark":"apply"');
  expect(part).not.toContain("090-1234-5678");
  expect(part).not.toContain('"box"');
  expect(p.images.map((i) => i.data)).toEqual(["AAAA", "BBBB"]);
  expect(learnPrompt(M_RUN, [], SCANS).text).toMatch(/## 押すと出る場所[^\n]*\n（なし）/);
});

it("a wrong run is set aside and the guides stay; a run may name a guide the app already has", () => {
  const { runs: _, ...guidesOnly } = WITH_RUNS;
  const d = validateDraft(WITH_RUNS, M_RUN) as Draft;
  expect(d).toMatchObject(guidesOnly);
  expect(d.runs).toEqual([{ ...RUN, targets: NOTICE.targets }]);
  expect(d.bad_runs).toEqual([{ guide_id: "nothing", reason: expect.stringMatching(/手順/) }]);
  expect((validateDraft(WITH_RUNS, M_RUN, ["nothing"]) as Draft).runs).toHaveLength(2);
  expect(validateDraft(guidesOnly, M_RUN)).toEqual({ ...guidesOnly, runs: [], bad_runs: [] });
});

it("the AI's draft and the fixed one are checked against the guides the app already has", async () => {
  const known = { guides: [{ id: "nothing", title: "前の手順", status: "approved" }], targets: [] };
  const p = learnPrompt(M_RUN, [], [], known);
  const { d, calls } = fakeDriver([step({ toolUses: [{ id: "c1", name: "save_draft", input: WITH_RUNS }] })]);
  const r = await draftWithAi(d, "claude-opus-5-5", p, M_RUN);
  expect(calls[0].tools).toEqual([saveDraftTool(M_RUN)]);
  expect(r.draft.runs!.map((x) => x.guide_id)).toEqual(["create_notice", "nothing"]);
  expect(fakeDraft(JSON.stringify(WITH_RUNS), M_RUN, p.known).draft.runs).toHaveLength(2);
  expect(fakeDraft(JSON.stringify(WITH_RUNS), M_RUN).draft.runs).toHaveLength(1);
});

it("the same places serve several runs", () => {
  const d = validateDraft({ targets: [...EXPORT.targets, ...NOTICE.targets], guides: WITH_RUNS.guides, runs: [RUN] }, M_RUN) as Draft;
  expect(d.runs![0].targets).toEqual(NOTICE.targets);
  expect(d.targets).toHaveLength(8);
});
