import { expect, it } from "vitest";
import { buildSystem, buildTools, describeScreen, describeTrigger } from "../src/prompt";
import type { Proposal } from "../src/contract";
import { EMPTY_GUIDES, type GuideSet } from "../src/guides";
import { EXPORT, GUIDES as set, GUIDES_WITH_RUNS as withRuns, M, M_RUN, NOTICE } from "./fixtures";

it("builds one tool per read plus the fixed tools, deterministically", () => {
  const t = buildTools(M, { short: false });
  expect(t.map((x) => x.name)).toEqual([...M.reads.map((r) => r.name), "get_attention", "search_help", "suggest_replies", "propose_request", "propose_actions"]);
  expect(JSON.stringify(buildTools(M, { short: false }))).toBe(JSON.stringify(t));
  expect(buildTools(M, { short: true }).map((x) => x.name)).toEqual(["get_attention", "propose_actions"]);
  expect(t.every((x) => x.eager_input_streaming === true)).toBe(true);
  expect(t[0].input_schema).toEqual(M.reads[0].params);
});

it("limits propose_actions to the manifest's actions and pages", () => {
  const p = buildTools(M, { short: false }).find((x) => x.name === "propose_actions")!;
  const opt = (p.input_schema as any).properties.proposals.items.properties.options.items.properties;
  expect(opt.action.enum).toEqual(["approve_time_corrections", "send_report_reminders", "open_page"]); // 「断る」 is on every card already
  expect(opt.page.enum).toEqual(M.pages.map((x) => x.id));
});

it("puts app name, pages and actions in the system prompt, and no help articles", () => {
  const s = buildSystem(M);
  expect(s).toContain(M.name);
  expect(s).toContain("シフト");
  expect(s).toContain("send_report_reminders");
  expect(s).toContain("打刻修正");
  expect(s).toContain("search_help");
  expect(s).toContain("生年月日");
  expect(buildSystem(M)).toBe(s);
});

it("refuses questions about information Mimo is never given, including the app's own list", () => {
  const s = buildSystem({ ...M, restricted_topics: ["契約終了日", "相談の種類"] });
  expect(s).toContain("その内容にはお答えできません");
  expect(s).toContain("契約終了日、相談の種類");
  expect(s).toContain("生年月日");
  // Without an app list, the fixed list still applies and no empty item is printed.
  expect(buildSystem(M)).toContain("その内容にはお答えできません");
  expect(buildSystem(M)).not.toContain("、、");
});

it("lets Mimo add what it can say for sure beyond the help articles, without inventing", () => {
  const s = buildSystem(M);
  expect(s).toContain("補足してよい");
  expect(s).not.toContain("だけを根拠にする");
  expect(s).toContain("存在しない機能や手順");
});

it("describes a trigger with notes first and open proposals", () => {
  const open = [{ id: "p1", title: "日報未提出 2名", summary: "佐藤さん・鈴木さん", priority: "low", options: [], status: "open", createdAt: 0 } as Proposal];
  const s = describeTrigger({ kind: "login", page: "dashboard" }, { userName: "森", open, attentionTotal: 4, notes: ["欠勤連絡に反応した"], now: new Date(Date.UTC(2026, 11, 15, 0)) });
  expect(s.startsWith("[その間のできごと]\n- 欠勤連絡に反応した")).toBe(true);
  expect(s).toContain("[きっかけ: login] 森さんがログインしました。");
  expect(s).toContain("4件");
  expect(s).toContain("[未処理の提案（1件）]\n- 日報未提出 2名: 佐藤さん・鈴木さん");
  expect(s).toContain("2026/12/15");
  const q = describeTrigger({ kind: "user_message", text: "有給は？" }, { userName: "森", open: [], notes: [], now: new Date() });
  expect(q.startsWith("[きっかけ: user_message] 森さんからの質問・依頼:\n有給は？")).toBe(true);
  expect(q).toContain("[未処理の提案（0件）]\nなし");
});

it("names the screen the user has open on every kind of turn", () => {
  const ctx = { userName: "森", open: [], notes: [], now: new Date(Date.UTC(2026, 11, 15, 3)), screen: "シフト（shifts）" };
  expect(describeTrigger({ kind: "user_message", text: "この画面の使い方は？" }, ctx)).toContain("[表示中の画面] シフト（shifts）");
  expect(describeTrigger({ kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "r" }, ctx)).toContain("[表示中の画面] シフト（shifts）");
  expect(describeTrigger({ kind: "user_message", text: "?" }, { ...ctx, screen: undefined })).not.toContain("[表示中の画面]");
});

it("matches the open screen to the manifest's pages by address, id or name", () => {
  const pages = [
    { id: "dashboard", name: "ダッシュボード", description: "", path: "#dashboard" },
    { id: "shifts", name: "シフト", description: "", path: "#shifts" },
    { id: "staff", name: "スタッフ", description: "", path: "/admin/staff" },
    { id: "reports", name: "日報", description: "" },
  ];
  expect(describeScreen(pages, { page: "Mobital 管理", path: "/admin#shifts/2026-12" })).toBe("シフト（shifts）");
  expect(describeScreen(pages, { page: "x", path: "/admin/staff/12" })).toBe("スタッフ（staff）");
  expect(describeScreen(pages, { page: "x", path: "/admin/staffing" })).toBe("「x」（画面の一覧にない画面）");
  expect(describeScreen(pages, { page: "reports" })).toBe("日報（reports）");
  expect(describeScreen(pages, { page: " 日報 " })).toBe("日報（reports）");
  expect(describeScreen(pages, { page: "鈴木さん（090-1234-5678）の詳細" })).toBe("「鈴木さん（***）の詳細」（画面の一覧にない画面）");
  expect(describeScreen(pages, {})).toBeUndefined();
  expect(describeScreen(pages, undefined)).toBeUndefined();
});

it("tells the model that this screen means the one on display", () => {
  expect(buildSystem(M)).toContain("「この画面」「ここ」は [表示中の画面] のこと");
});

it("tells the model to answer a request with a button, or with the screen and steps", () => {
  const s = buildSystem(M);
  // A request that an action covers becomes a button; nothing runs until it is pressed.
  expect(s).toContain("頼まれた作業が「操作」にあれば、propose_actions でその操作のボタンを出す");
  expect(s).toContain("実行した・送ったとは言わない");
  expect(s).toContain("対象がはっきりしないときは、ボタンを出す前に聞き返す");
  // A request that no action covers: the nearest way first, a wish to the operator last.
  expect(s).toContain("「操作」にない作業は、下の「操作にない作業を頼まれたとき」の順に考える。");
  expect(s).toContain("open_page の選択肢");
});

it("tells the model when a pressed action did not go through", () => {
  const ctx = { userName: "森", open: [], notes: [], now: new Date(Date.UTC(2026, 11, 15, 3)) };
  const failed = describeTrigger({ kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "すでに処理済みでした。", ok: false }, ctx);
  expect(failed).toContain("実行結果（うまくいきませんでした）: すでに処理済みでした。");
  expect(describeTrigger({ kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "送りました。" }, ctx)).toContain("実行結果: 送りました。");
});

it("propose_actions takes an optional source_id", () => {
  const t = buildTools(M, { short: false }).find((x) => x.name === "propose_actions")!;
  const item = (t.input_schema as any).properties.proposals.items;
  expect(item.properties.source_id).toMatchObject({ type: "string", maxLength: 100 });
  expect(item.required).not.toContain("source_id");
});

it("tells the AI to fill source_id, not to repeat itself, and to speak only of new things on events", () => {
  const s = buildSystem(M);
  expect(s).toContain("source_id");
  expect(s).toContain("同じあいさつや説明を繰り返さない");
  expect(s).toContain("新しく増えたことだけ");
  expect(s).toContain("言い回しを変えても重ねて出さない");
  expect(s).not.toContain("「未処理の提案」に挙がっているものと同じ内容は、重ねて提示しない。");
});

it("lists offered guides by id, title and phrases only, and adds the guide tools only with guides on long calls", () => {
  const s = buildSystem(M, set);
  expect(s).toContain("# 画面の案内（start_guide に使う）");
  expect(s).toContain("- approve_corrections: 打刻修正を承認する（言い換え: 打刻の申請を通したい、打刻修正の承認のしかた）");
  expect(s).toContain("「やり方を知りたい」は案内、「やってほしい」は propose_actions のボタン。");
  expect(s).not.toContain("承認したい行の"); // no step text
  expect(s).not.toContain("attendance.approve"); // no places
  expect(buildSystem(M)).toBe(buildSystem(M, EMPTY_GUIDES)); // unchanged without guides (prompt cache)
  expect(buildSystem(M)).not.toContain("start_guide");
  const names = (o: any) => buildTools(M, o).map((t) => t.name);
  expect(names({ short: false, guides: set })).toEqual([...M.reads.map((r) => r.name), "get_attention", "search_help", "start_guide", "find_place", "point_at", "suggest_replies", "propose_request", "propose_actions"]);
  expect(names({ short: true, guides: set })).toEqual(["get_attention", "propose_actions"]);
  expect(names({ short: false })).not.toContain("start_guide");
  expect(names({ short: false, guides: EMPTY_GUIDES })).not.toContain("start_guide");
  const tools = buildTools(M, { short: false, guides: set });
  expect((tools.find((t) => t.name === "start_guide")!.input_schema as any).properties.guide_id.enum).toEqual(["approve_corrections", "search_employee"]);
  const point = tools.find((t) => t.name === "point_at")!.input_schema as any;
  expect(point.properties.target_id.enum).toEqual(["attendance.approve", "attendance.list", "employees.search"]);
  expect(point.properties.say.maxLength).toBe(60);
});

it("suggest_replies takes 2 to 4 short replies, on long calls only", () => {
  const r = buildTools(M, { short: false }).find((x) => x.name === "suggest_replies")!;
  expect(r.input_schema).toMatchObject({ required: ["replies"], properties: { replies: { type: "array", minItems: 2, maxItems: 4, items: { type: "string", maxLength: 20 } } } });
  expect(buildTools(M, { short: true }).some((x) => x.name === "suggest_replies")).toBe(false);
});

it("tells the model about 後で/断る on every card and about reply buttons", () => {
  const sys = buildSystem(M, EMPTY_GUIDES);
  expect(sys).toContain("どのカードにもサービスが「後で」「断る」を付けるので、見送りの選択肢は付けない");
  expect(sys).toContain("suggest_replies");
  expect(sys).not.toContain("見送りは dismiss");
});

// ---------- requests no action covers ----------

const orderOf = (s: string) => s.slice(s.indexOf("# 操作にない作業を頼まれたとき"), s.indexOf("# 注意")).split("\n").filter((l) => /^\d\. /.test(l));

it("goes through the ways this user has, from the nearest, and ends with a wish to the operator", () => {
  const plain = orderOf(buildSystem(M));
  expect(plain.map((l) => l.split("、")[0].slice(0, 16))).toEqual(["1. search_help の", "2. どれもなければ", "3. それでも足りなければ「ご要"]);
  expect(plain[1]).toContain("何のためか（何を、どこで使いたいか）を1回だけ聞く");
  expect(plain[1]).toContain("確かめていないことは言わない");
  expect(plain[2]).toContain("propose_request");
  const guided = orderOf(buildSystem(M, set));
  expect(guided).toHaveLength(4);
  expect(guided[0]).toContain("start_guide");
  const run = orderOf(buildSystem(M_RUN, withRuns));
  expect(run).toHaveLength(5);
  expect(run[0]).toContain("propose_run");
  expect(run[1]).toContain("start_guide");
});

it("without runs the model hears nothing about operating for the user", () => {
  for (const s of [buildSystem(M), buildSystem(M, set), buildSystem(M_RUN, { ...withRuns, runs: undefined }), buildSystem(M_RUN, { ...withRuns, runs: new Map() })]) {
    expect(s).not.toContain("propose_run");
    expect(s).not.toContain("代わりに操作");
  }
  const names = (guides?: GuideSet) => buildTools(M, { short: false, guides }).map((t) => t.name);
  expect(names(set)).not.toContain("propose_run");
  expect(names({ ...withRuns, runs: new Map() })).not.toContain("propose_run");
  expect(names()).toContain("propose_request");
});

it("lists runs with their conditions, and never their places or step text", () => {
  const s = buildSystem(M_RUN, withRuns);
  expect(s).toContain("# 代わりに操作できる手順（propose_run に使う）");
  expect(s).toContain("- export_reports: 日報を CSV で書き出す。条件: from=期間のはじめ［必須・日付］、to=期間のおわり［必須・日付］、dept=部署［任意・選択］\n  聞き方: from「いつからの日報にしますか？」、to「いつまでの日報にしますか？」");
  expect(s).toContain("- create_notice: お知らせを作る。条件: title=題名［必須・文字］、body=本文［必須・長い文字］");
  for (const x of ["期間のはじめの欄", "reports.csv", "保存する］を押します", "どの部署にしますか？"]) expect(s).not.toContain(x);
  expect(s).toContain("1つの頼みごとで2回まで");
  expect(buildSystem(M_RUN, withRuns)).toBe(s);
  // 「やってほしい」 no longer means a button only.
  expect(s).toContain("「やり方を知りたい」は案内、「やってほしい」は propose_actions のボタンか propose_run の計画カード。");
});

it("writes choices that are the same everywhere, and a run without conditions", () => {
  const scope = { name: "scope", label: "公開範囲", kind: "choice" as const, required: false, ask: "", choices: ["全員", "店長だけ"] };
  const runs = new Map([["create_notice", { ...NOTICE, params: [scope] }], ["export_reports", { ...EXPORT, params: [] }]]);
  const s = buildSystem(M_RUN, { ...withRuns, runs });
  expect(s).toContain("- create_notice: お知らせを作る。条件: scope=公開範囲［任意・選択。候補: 全員／店長だけ］");
  expect(s).toContain("- export_reports: 日報を CSV で書き出す。条件なし");
  expect(s).not.toContain("聞き方:");
});

it("marks careful guides, which it only points at", () => {
  const s = buildSystem(M_RUN, withRuns);
  expect(s).toContain("- delete_notice: お知らせを削除する（大切な操作）（言い換え: お知らせを消したい）");
  expect(s).toContain("「大切な操作のため、場所のご案内だけします。」と添えて start_guide で案内する");
  expect(s).toContain("- create_notice: お知らせを作る（言い換え:");
  expect(buildSystem(M, set)).not.toContain("大切な操作");
});

it("a careful title the operator allowed anyway (such as an export) is not called one it only points at", () => {
  const guides = withRuns.guides.map((g) => (g.id === "export_reports" ? { ...g, title: "請求前チェックを CSV で書き出す" } : g));
  const s = buildSystem(M_RUN, { ...withRuns, guides });
  expect(s).toContain("- export_reports: 請求前チェックを CSV で書き出す（言い換え:");
  expect(s).toContain("- delete_notice: お知らせを削除する（大切な操作）");
  expect(buildSystem(M_RUN, { ...withRuns, guides: guides.filter((g) => g.id !== "delete_notice") })).not.toContain("大切な操作");
  // Without the permission it is one of them again.
  const only = new Map([...withRuns.runs!].filter(([id]) => id !== "export_reports"));
  expect(buildSystem(M_RUN, { ...withRuns, guides, runs: only })).toContain("- export_reports: 請求前チェックを CSV で書き出す（大切な操作）");
});

it("offers the run tool with this user's runs only, and neither new tool on short calls", () => {
  const tools = buildTools(M_RUN, { short: false, guides: withRuns });
  expect(tools.map((t) => t.name).slice(-6)).toEqual(["find_place", "point_at", "propose_run", "suggest_replies", "propose_request", "propose_actions"]);
  const run = tools.find((t) => t.name === "propose_run")!.input_schema as any;
  expect(run.properties.guide_id.enum).toEqual(["create_notice", "export_reports"]);
  expect(run.required).toEqual(["guide_id", "values"]);
  const wish = tools.find((t) => t.name === "propose_request")!.input_schema as any;
  expect([wish.required, wish.properties.wish.maxLength, wish.properties.purpose.maxLength]).toEqual([["wish", "purpose"], 200, 200]);
  expect(buildTools(M_RUN, { short: true, guides: withRuns }).map((t) => t.name)).toEqual(["get_attention", "propose_actions"]);
});
