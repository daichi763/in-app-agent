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
  ["ends with a field", edit(NOTICE, (x) => x.steps.pop()), /最後の段が、作業を終えるボタンになっていません/],
  ["ends with a private field", edit(NOTICE, (x) => (x.steps.splice(3, 1, fill("notices.phone", "tel")), x.params.push({ ...PARAM, name: "tel" }))), /最後の段/],
  ["only opens a page at the end", edit(NOTICE, (x) => x.steps.push({ page: "reports", target: "", say: "", do: "open" })), /最後の段/],
  ["has no steps", edit(NOTICE, (x) => (x.steps = [])), /段が1つもありません/],
  ["has 13 steps", edit(NOTICE, (x) => (x.steps = Array(13).fill(x.steps[0]))), /段が13個あります（12個まで）/],
  ["has a step that is no step", edit(NOTICE, (x) => (x.steps[0] = "押す")), /1 番目の段: 読めませんでした/],
  ["uses a condition twice", edit(NOTICE, (x) => (x.steps[2].param = "title")), /3 番目の段: 利用者に聞くこと「題名」を2回使っています/],
  ["fills one field twice", edit(NOTICE, (x) => (x.steps[2].target = "notices.title")), /3 番目の段: 場所「題名の欄」を2回使っています/],
  ["fills a field without a condition", edit(NOTICE, (x) => delete x.steps[1].param), /2 番目の段: 利用者に聞くことが決まっていません/],
  ["names a condition that is not there", edit(NOTICE, (x) => (x.steps[1].param = "nope")), /2 番目の段: 利用者に聞くこと「nope」がありません/],
  ["has a condition no step uses", edit(NOTICE, (x) => x.params.push(PARAM)), /利用者に聞くこと「メモ」を使う段がありません/],
  ["types into a button", edit(NOTICE, (x) => (x.steps[1].target = "notices.save")), /2 番目の段: 場所「保存するボタン」はボタンなので、文字や日付を入れられません/],
  ["presses a field", edit(NOTICE, (x) => (x.steps[0].target = "notices.title")), /1 番目の段: 場所「題名の欄」は文字を入れる欄なので、押して進めません/],
  ["puts a text into a date field", edit(EXPORT, (x) => (x.params[0].kind = "text")), /1 番目の段: 利用者に聞くこと「.+」（文字）は、場所「.+」（日付の欄）に入れられません/],
  ["puts yes or no into a line of text", edit(NOTICE, (x) => (x.params[0].kind = "bool")), /2 番目の段: .*（はい・いいえ）は、.*（文字を入れる欄）に/],
  ["puts yes or no into a list", edit(EXPORT, (x) => (x.params[2].kind = "bool")), /3 番目の段: .*（はい・いいえ）は、.*（選ぶ欄）に/],
  ["puts a text into a check box", edit(NOTICE, (x) => (x.steps.splice(1, 0, { ...fill("notices.pin", "memo"), do: "check" }), x.params.push(PARAM))), /2 番目の段: .*（文字）は、.*（印を付ける欄）に/],
  ["finds a place only by its looks", edit(NOTICE, (x) => (x.steps[3].target = "notices.css")), /4 番目の段: 場所「見た目だけの場所」を、ミモが名前で見分けられません/],
  ["finds a place by its role alone", edit(NOTICE, (x) => (x.steps[3].target = "notices.unnamed")), /4 番目の段: 場所「名前のないボタン」を、ミモが名前で見分けられません/],
  ["names a place that is not there", edit(NOTICE, (x) => (x.steps[0].target = "nope")), /1 番目の段: 操作する場所「nope」がありません/],
  ["has a step without a place", edit(NOTICE, (x) => delete x.steps[1].target), /2 番目の段: 操作する場所が決まっていません/],
  ["names a place on another page", edit(NOTICE, (x) => (x.steps[0].page = "reports")), /1 番目の段: 場所「お知らせを作るボタン」は別の画面（お知らせ）にあります/],
  ["names a page that is not there", edit(NOTICE, (x) => (x.steps[0].page = "nope")), /1 番目の段: 画面「nope」がありません/],
  ["has a step without a page", edit(NOTICE, (x) => (x.steps[0].page = null)), /1 番目の段: 画面が決まっていません/],
  ["has a step of an unknown kind", edit(NOTICE, (x) => (x.steps[0].do = "hover")), /1 番目の段: 「hover」という操作はできません/],
  ["has a step without what to do", edit(NOTICE, (x) => delete x.steps[0].do), /1 番目の段: 何をする段かが決まっていません/],
  ["has a step with nothing to say", edit(NOTICE, (x) => (x.steps[0].say = " ")), /1 番目の段: 吹き出しの一言が、空か60文字を超えています/],
  ["has seven conditions", edit(NOTICE, (x) => (x.params = Array.from({ length: 7 }, (_, i) => ({ ...PARAM, name: `p${i}` })))), /利用者に聞くことが7個あります（6個まで）/],
  ["has a condition that is no condition", edit(NOTICE, (x) => (x.params[1] = "本文")), /利用者に聞くことの2つ目が読めませんでした/],
  ["has two conditions of one name", edit(NOTICE, (x) => x.params.push(x.params[0])), /利用者に聞くこと「題名」が、ほかの聞くことと重なっています/],
  ["has a condition with a bad name", edit(NOTICE, (x) => (x.params[0].name = "Title")), /利用者に聞くこと「題名」に、使えない名前が付いています/],
  ["has a condition without a name", edit(NOTICE, (x) => delete x.params[0].name), /利用者に聞くこと「題名」に、使えない名前が付いています/],
  ["has a condition named like a part of every object", edit(NOTICE, (x) => ((x.params[0].name = "constructor"), (x.steps[1].param = "constructor"))), /「題名」に、使えない名前/],
  ["has a condition without a question", edit(NOTICE, (x) => (x.params[0].ask = "")), /「題名」の聞き方が、空か60文字を超えています/],
  ["has a question of 61 letters", edit(NOTICE, (x) => (x.params[0].ask = "あ".repeat(61))), /「題名」の聞き方が、空か60文字を超えています/],
  ["has a condition label of 21 letters", edit(NOTICE, (x) => (x.params[0].label = "あ".repeat(21))), /利用者に聞くことの1つ目の名前が、空か20文字を超えています/],
  ["has a condition without a label", edit(NOTICE, (x) => delete x.params[1].label), /利用者に聞くことの2つ目の名前が、空か20文字を超えています/],
  ["has a condition of an unknown kind", edit(NOTICE, (x) => (x.params[0].kind = "file")), /「題名」の種類が決まっていません/],
  ["does not say if a condition is required", edit(NOTICE, (x) => delete x.params[0].required), /「題名」を、必ず聞くかどうかが決まっていません/],
  ["has 21 choices", edit(EXPORT, (x) => (x.params[2].choices = Array.from({ length: 21 }, (_, i) => `候補${i}`))), /の候補が正しくありません（20個まで/],
  ["has a choice that is not text", edit(EXPORT, (x) => (x.params[2].choices = ["フロア", 3])), /の候補が正しくありません/],
  ["is not made of lists", { guide_id: "create_notice", steps: {}, params: [] }, /下書きの形が読めませんでした/],
])("sets aside a run that %s", (_, run, why) => {
  const r = check(run, raw(EXPORT).guide_id === run.guide_id ? raw(NOTICE) : raw(EXPORT));
  expect(r.runs).toHaveLength(1);
  expect(r.bad_runs).toEqual([{ guide_id: run.guide_id, reason: expect.stringMatching(why) }]);
  // The operator reads it on the admin page: whose slip it was, no words of the draft's format, and what to do.
  const { reason } = r.bad_runs[0];
  expect(reason).toMatch(/^AI の下書きに誤りがありました。.+。学び直すと直ることがあります。$/);
  expect(reason).not.toMatch(/undefined|null|NaN|\[object|targets|params?|kind|role|required|choices|label|notices\.|reports\.|マニフェスト|（say）|（ask）/);
});
