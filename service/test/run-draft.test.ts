import { expect, it } from "vitest";
import type { Target } from "../src/guides";
import { RUN_LIMITS, RUN_SYSTEM, validateRuns, type RunDraft } from "../src/run-draft";
import { EXPORT, M_RUN, NOTICE } from "./fixtures";

const place = (id: string, page: string, label: string, locator: Target["locator"], kind: Target["kind"] = "one"): Target => ({ id, page, label, description: "", kind, locator });
const EXTRA = [
  place("notices.row", "notices", "行の削除ボタン", { role: "button", name: "削除" }, "scope"),
  place("notices.qty", "notices", "行の数の欄", { role: "textbox", name: "数" }, "scope"),
  place("notices.phone", "notices", "連絡用の欄", { role: "textbox", name: "電話番号" }),
  place("notices.memo", "notices", "メモの欄", { role: "textbox", name: "メモ" }),
  place("notices.pin", "notices", "固定の印", { role: "checkbox", name: "上に固定する" }),
  place("notices.home", "notices", "自宅の住所の欄", { role: "textbox", name: "送り先" }),
  place("notices.css", "notices", "見た目だけの場所", { css: ".save" }),
  place("notices.unnamed", "notices", "名前のないボタン", { role: "button", css: ".save" }),
];
const TARGETS = new Map([...EXPORT.targets, ...NOTICE.targets, ...EXTRA].map((t) => [t.id, t]));
const GUIDE_IDS = new Set(["export_reports", "create_notice", "old"]);

type Raw = { guide_id: string; steps: any[]; params: any[] };
/** What the AI would write for a run (without what learning adds: long). */
const raw = (r: { guide_id: string; steps: unknown[]; params: any[] }): Raw => JSON.parse(JSON.stringify({ guide_id: r.guide_id, steps: r.steps, params: r.params.map(({ long: _, ...p }) => p) }));
const edit = (r: typeof NOTICE, f: (x: Raw) => void): Raw => {
  const x = raw(r);
  f(x);
  return x;
};
const check = (...runs: unknown[]) => validateRuns(runs, TARGETS, GUIDE_IDS, M_RUN);
const PARAM = { name: "memo", label: "メモ", kind: "text", required: false, ask: "メモは何と書きますか？" };
const fill = (target: string, param: string) => ({ page: "notices", target, say: "入れます", do: "fill", param });

it("limits are the plan's", () => expect(RUN_LIMITS).toMatchObject({ steps: 12, params: 6, choices: 20, ask: 60, label: 20 }));

it("keeps good runs with only the places they use, and sets bad ones aside", () => {
  const r = check(raw(EXPORT), { ...raw(EXPORT), guide_id: "nothing" }, "なにこれ", raw(NOTICE), raw(EXPORT));
  expect(r.runs).toEqual<RunDraft[]>([
    { guide_id: "export_reports", steps: EXPORT.steps, params: EXPORT.params, targets: EXPORT.targets },
    { guide_id: "create_notice", steps: NOTICE.steps, params: raw(NOTICE).params, targets: NOTICE.targets },
  ]);
  expect(r.bad_runs).toEqual([
    { guide_id: "nothing", reason: expect.stringMatching(/手順「nothing」/) },
    { guide_id: "export_reports", reason: expect.stringMatching(/2つ/) },
  ]);
});

it("takes ten runs at most", () => {
  const ids = Array.from({ length: 11 }, (_, i) => `g${i}`);
  const r = validateRuns(ids.map((guide_id) => ({ ...raw(NOTICE), guide_id })), TARGETS, new Set(ids), M_RUN);
  expect(r.runs).toHaveLength(10);
  expect(r.bad_runs).toEqual([{ guide_id: "g10", reason: expect.stringMatching(/10件/) }]);
});

it("nothing drafted, or not a list, is no run and no failure", () => {
  for (const x of [undefined, null, [], "x", {}]) expect(validateRuns(x, TARGETS, GUIDE_IDS, M_RUN)).toEqual({ runs: [], bad_runs: [] });
});

it("a page may be opened on its own, and choices and a wait for the user are kept", () => {
  const r = check(
    edit(EXPORT, (x) => {
      x.steps.unshift({ page: "dashboard", say: "", do: "open", target: "なにか" });
      x.params[2].choices = ["フロア", "キッチン"];
      x.params[0].choices = ["日付に候補はない"];
      x.steps[4] = { page: "reports", target: "reports.csv", say: "書き出す前に見てください", do: "user", param: "from" };
    }),
  );
  expect(r.bad_runs).toEqual([]);
  expect(r.runs[0].steps[0]).toEqual({ page: "dashboard", target: "", say: "", do: "open" });
  expect(r.runs[0].steps[4]).toEqual({ page: "reports", target: "reports.csv", say: "書き出す前に見てください", do: "user" });
  expect(r.runs[0].params.map((p) => p.choices)).toEqual([undefined, undefined, ["フロア", "キッチン"]]);
});

it("turns a place in every row and private fields into the user's own steps, without their conditions", () => {
  const r = check(
    edit(NOTICE, (x) => {
      x.steps.splice(1, 0, { page: "notices", target: "notices.row", say: "行の［削除］を押します", do: "click" }, fill("notices.qty", "qty"), fill("notices.phone", "tel"), fill("notices.memo", "mail"), fill("notices.home", "to"));
      x.params.push({ ...PARAM, name: "to", label: "送り先" }, { ...PARAM, name: "qty", label: "数" }, { ...PARAM, name: "tel", label: "番号" }, { ...PARAM, name: "mail", label: "送り先のメール" });
    }),
  );
  expect(r.bad_runs).toEqual([]);
  expect(r.runs[0].steps.map((s) => [s.target, s.do, s.param])).toEqual([
    ["notices.create", "click", undefined],
    ["notices.row", "user", undefined],
    ["notices.qty", "user", undefined],
    ["notices.phone", "user", undefined], // the field's own name on the screen
    ["notices.memo", "user", undefined], // the condition's name
    ["notices.home", "user", undefined], // the place's name
    ["notices.title", "fill", "title"],
    ["notices.body", "fill", "body"],
    ["notices.save", "click", undefined],
  ]);
  expect(r.runs[0].params.map((p) => p.name)).toEqual(["title", "body"]);
});

it("a date or a month may go into a line of text: many apps draw their own date fields", () => {
  for (const kind of ["text", "date", "month"]) {
    const r = check(edit(NOTICE, (x) => (x.params[0].kind = kind)));
    expect(r.bad_runs).toEqual([]);
    expect(r.runs[0].params[0].kind).toBe(kind);
  }
  expect(RUN_SYSTEM).toContain("textbox は text（日付や月を入れる欄なら date か month）");
});

it("a button whose name sounds private is still pressed: nothing is typed there", () => {
  const mail = place("notices.mail", "notices", "メールの設定ボタン", { role: "button", name: "メールの設定" });
  const r = validateRuns([edit(NOTICE, (x) => x.steps.splice(1, 0, { page: "notices", target: mail.id, say: "押します", do: "click" }))], new Map([...TARGETS, [mail.id, mail]]), GUIDE_IDS, M_RUN);
  expect(r.runs[0].steps[1]).toMatchObject({ target: "notices.mail", do: "click" });
});

it.each<[string, Raw | Record<string, unknown>, RegExp]>([
  ["ends with a field", edit(NOTICE, (x) => x.steps.pop()), /最後の段/],
  ["ends with a private field", edit(NOTICE, (x) => (x.steps.splice(3, 1, fill("notices.phone", "tel")), x.params.push({ ...PARAM, name: "tel" }))), /最後の段/],
  ["only opens a page at the end", edit(NOTICE, (x) => x.steps.push({ page: "reports", target: "", say: "", do: "open" })), /最後の段/],
  ["has no steps", edit(NOTICE, (x) => (x.steps = [])), /12/],
  ["has 13 steps", edit(NOTICE, (x) => (x.steps = Array(13).fill(x.steps[0]))), /12/],
  ["uses a condition twice", edit(NOTICE, (x) => (x.steps[2].param = "title")), /3番目の段.*2回/],
  ["fills one field twice", edit(NOTICE, (x) => (x.steps[2].target = "notices.title")), /3番目の段.*2回/],
  ["fills a field without a condition", edit(NOTICE, (x) => delete x.steps[1].param), /2番目の段.*条件/],
  ["names a condition that is not there", edit(NOTICE, (x) => (x.steps[1].param = "nope")), /2番目の段.*nope/],
  ["has a condition no step uses", edit(NOTICE, (x) => x.params.push(PARAM)), /memo/],
  ["types into a button", edit(NOTICE, (x) => (x.steps[1].target = "notices.save")), /2番目の段.*button/],
  ["presses a field", edit(NOTICE, (x) => (x.steps[0].target = "notices.title")), /1番目の段.*textbox/],
  ["puts a text into a date field", edit(EXPORT, (x) => (x.params[0].kind = "text")), /1番目の段.*text/],
  ["puts yes or no into a line of text", edit(NOTICE, (x) => (x.params[0].kind = "bool")), /2番目の段.*bool/],
  ["puts yes or no into a list", edit(EXPORT, (x) => (x.params[2].kind = "bool")), /3番目の段.*bool/],
  ["puts a text into a check box", edit(NOTICE, (x) => (x.steps.splice(1, 0, { ...fill("notices.pin", "memo"), do: "check" }), x.params.push(PARAM))), /2番目の段.*text/],
  ["finds a place only by its looks", edit(NOTICE, (x) => (x.steps[3].target = "notices.css")), /4番目の段.*role/],
  ["finds a place by its role alone", edit(NOTICE, (x) => (x.steps[3].target = "notices.unnamed")), /4番目の段.*name/],
  ["names a place that is not there", edit(NOTICE, (x) => (x.steps[0].target = "nope")), /1番目の段.*nope/],
  ["names a place on another page", edit(NOTICE, (x) => (x.steps[0].page = "reports")), /1番目の段.*notices/],
  ["names a page that is not there", edit(NOTICE, (x) => (x.steps[0].page = "nope")), /1番目の段.*nope/],
  ["has a step of an unknown kind", edit(NOTICE, (x) => (x.steps[0].do = "hover")), /1番目の段.*hover/],
  ["has a step with nothing to say", edit(NOTICE, (x) => (x.steps[0].say = " ")), /1番目の段.*一言/],
  ["has seven conditions", edit(NOTICE, (x) => (x.params = Array.from({ length: 7 }, (_, i) => ({ ...PARAM, name: `p${i}` })))), /6/],
  ["has two conditions of one name", edit(NOTICE, (x) => x.params.push(x.params[0])), /title/],
  ["has a condition with a bad name", edit(NOTICE, (x) => (x.params[0].name = "Title")), /Title/],
  ["has a condition named like a part of every object", edit(NOTICE, (x) => ((x.params[0].name = "constructor"), (x.steps[1].param = "constructor"))), /constructor/],
  ["has a condition without a question", edit(NOTICE, (x) => (x.params[0].ask = "")), /聞/],
  ["has a question of 61 letters", edit(NOTICE, (x) => (x.params[0].ask = "あ".repeat(61))), /60/],
  ["has a condition label of 21 letters", edit(NOTICE, (x) => (x.params[0].label = "あ".repeat(21))), /20/],
  ["has a condition of an unknown kind", edit(NOTICE, (x) => (x.params[0].kind = "file")), /file/],
  ["does not say if a condition is required", edit(NOTICE, (x) => delete x.params[0].required), /required/],
  ["has 21 choices", edit(EXPORT, (x) => (x.params[2].choices = Array.from({ length: 21 }, (_, i) => `候補${i}`))), /20/],
  ["has a choice that is not text", edit(EXPORT, (x) => (x.params[2].choices = ["フロア", 3])), /候補/],
  ["is not made of lists", { guide_id: "create_notice", steps: {}, params: [] }, /形/],
])("sets aside a run that %s", (_, run, why) => {
  const r = check(run, raw(EXPORT).guide_id === run.guide_id ? raw(NOTICE) : raw(EXPORT));
  expect(r.runs).toHaveLength(1);
  expect(r.bad_runs).toEqual([{ guide_id: run.guide_id, reason: expect.stringMatching(why) }]);
});
