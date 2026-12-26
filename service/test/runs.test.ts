import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Manifest } from "../src/contract";
import { loadGuideSet } from "../src/guides";
import { checkValues, toClientPlan, toClientRun, toSelfGuide, type RunDef, type RunPlan } from "../src/runs";
import { isPrivateLabel, isSensitive } from "../src/sensitive";
import { EXPORT, GUIDES_WITH_RUNS, M_RUN, NOTICE } from "./fixtures";

const plan = (run: RunDef, values: RunPlan["values"], user_fills: string[] = []): RunPlan => ({
  id: "r1", run_id: "run-1", guide_id: run.guide_id, title: GUIDES_WITH_RUNS.guides.find((g) => g.id === run.guide_id)!.title,
  version: run.verified_version, effect: run.effect, values, user_fills, createdAt: 0, status: "open",
});

describe("which runs are offered", () => {
  const guide = GUIDES_WITH_RUNS.guides.find((g) => g.id === "export_reports")!;
  const putRun = (o: Partial<{ allowed: number; effect: string; version: string; steps: string }> = {}) =>
    env.DB.prepare(
      `INSERT OR REPLACE INTO guide_runs (app_id, guide_id, steps, params, targets, effect, download, verified_version, allowed, updated_at)
       VALUES ('shiftnote', 'export_reports', ?, ?, ?, ?, 1, ?, ?, 1)`,
    )
      .bind(o.steps ?? JSON.stringify(EXPORT.steps), JSON.stringify(EXPORT.params), JSON.stringify(EXPORT.targets), o.effect ?? "view", o.version ?? M_RUN.version, o.allowed ?? 1)
      .run();
  const load = async (m: Manifest = M_RUN) => {
    const set = await loadGuideSet(env, "shiftnote", m);
    return { guide: set.guides.some((g) => g.id === "export_reports"), run: set.runs?.get("export_reports") };
  };

  beforeEach(async () => {
    const t = GUIDES_WITH_RUNS.targets.get("reports.csv")!;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM guide_runs"),
      env.DB.prepare("INSERT OR REPLACE INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', ?, ?, ?, '', ?, ?)").bind(t.id, t.page, t.label, t.kind, JSON.stringify(t.locator)),
      env.DB.prepare(
        `INSERT OR REPLACE INTO guides (app_id, id, title, phrases, steps, pages, status, verified_version, status_at, updated_at)
         VALUES ('shiftnote', ?, ?, ?, ?, ?, 'approved', ?, 1, 1)`,
      ).bind(guide.id, guide.title, JSON.stringify(guide.phrases), JSON.stringify(guide.steps), JSON.stringify(guide.pages), M_RUN.version),
    ]);
  });

  it("offers a run with its own places once an operator allowed it", async () => {
    await putRun();
    expect(await load()).toEqual({ guide: true, run: EXPORT });
  });

  it("offers no run that is not allowed, is guidance only or was checked on another version; the guide stays", async () => {
    for (const o of [{ allowed: 0 }, { effect: "none" }, { version: "older" }]) {
      await putRun(o);
      expect(await load(), JSON.stringify(o)).toEqual({ guide: true, run: undefined });
    }
  });

  it("offers no run to an app that did not agree, whatever the table says", async () => {
    await putRun();
    expect(await load({ ...M_RUN, allow_run: false })).toEqual({ guide: true, run: undefined });
    expect(await load({ ...M_RUN, allow_run: undefined })).toEqual({ guide: true, run: undefined });
  });

  it("offers no run with a step on a page the user cannot see", async () => {
    await putRun({ steps: JSON.stringify([{ page: "secret", target: "", say: "", do: "open" }, ...EXPORT.steps]) });
    expect(await load()).toEqual({ guide: true, run: undefined });
  });

  it("offers no run whose guide is not in use", async () => {
    await putRun();
    await env.DB.prepare("UPDATE guides SET status = 'disabled' WHERE id = 'export_reports'").run();
    expect(await load()).toEqual({ guide: false, run: undefined });
  });

  it("leaves out a run it cannot read, and says so in the log", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const steps of ["{", "{}", "[]", JSON.stringify([{ page: "reports", target: "reports.nothing", say: "", do: "click" }])]) {
      await putRun({ steps });
      expect(await load(), steps).toEqual({ guide: true, run: undefined });
    }
    expect(err).toHaveBeenCalledTimes(4);
    err.mockRestore();
  });
});

describe("checking the values", () => {
  const good = { from: "2026-11-01", to: "2026-11-30" };

  it("takes the required values and leaves optional ones out", () => {
    expect(checkValues(EXPORT, good, undefined)).toEqual({ ok: true, values: good, user_fills: [] });
    expect(checkValues(EXPORT, { ...good, dept: "フロア" }, [])).toEqual({ ok: true, values: { ...good, dept: "フロア" }, user_fills: [] });
  });

  it("asks for a missing required value", () => {
    const error = "必須の条件「期間のおわり」がありません。利用者に聞くか、user_fills に入れてください。";
    expect(checkValues(EXPORT, { from: "2026-11-01" }, undefined)).toEqual({ ok: false, error });
    expect(checkValues(EXPORT, { from: "2026-11-01", to: "  " }, undefined)).toEqual({ ok: false, error });
    expect(checkValues(EXPORT, { from: "2026-11-01", to: null }, undefined)).toEqual({ ok: false, error });
  });

  it("leaves a required value to the user when asked to", () => {
    expect(checkValues(EXPORT, { from: "2026-11-01" }, ["to"])).toEqual({ ok: true, values: { from: "2026-11-01" }, user_fills: ["to"] });
    expect(checkValues(EXPORT, undefined, ["to", "from"])).toEqual({ ok: true, values: {}, user_fills: ["from", "to"] });
  });

  it("refuses names it does not know and shapes it cannot read", () => {
    expect(checkValues(EXPORT, { ...good, shop: "本館" }, undefined)).toEqual({ ok: false, error: "条件「shop」はありません。使えるのは from、to、dept です。" });
    expect(checkValues(EXPORT, good, ["shop"])).toEqual({ ok: false, error: "条件「shop」はありません。使えるのは from、to、dept です。" });
    expect(checkValues(EXPORT, "from", undefined).ok).toBe(false);
    expect(checkValues(EXPORT, ["from"], undefined).ok).toBe(false);
    expect(checkValues(EXPORT, good, "to").ok).toBe(false);
  });

  it("refuses dates and months that do not exist", () => {
    const wrong = "「期間のはじめ」は、実在する日付を YYYY-MM-DD の形で入れてください。";
    for (const from of ["2026-02-30", "2026/11/01", "2026-13-01", "11月1日", "2026-11", 20261101]) expect(checkValues(EXPORT, { ...good, from }, undefined), String(from)).toEqual({ ok: false, error: wrong });
    const month: RunDef = { ...EXPORT, params: [{ name: "from", label: "対象の月", kind: "month", required: true, ask: "" }] };
    expect(checkValues(month, { from: "2026-11" }, undefined).ok).toBe(true);
    for (const from of ["2026-13", "2026-11-01", "2026-00"]) expect(checkValues(month, { from }, undefined), from).toEqual({ ok: false, error: "「対象の月」は、実在する月を YYYY-MM の形で入れてください。" });
  });

  it("keeps texts to 200 letters, long fields to 2,000", () => {
    expect(checkValues(NOTICE, { title: "あ".repeat(200), body: "い".repeat(2000) }, undefined).ok).toBe(true);
    expect(checkValues(NOTICE, { title: "あ".repeat(201), body: "い" }, undefined)).toEqual({ ok: false, error: "「題名」は200文字までにしてください。" });
    expect(checkValues(NOTICE, { title: "あ", body: "い".repeat(2001) }, undefined)).toEqual({ ok: false, error: "「本文」は2000文字までにしてください。" });
  });

  it("keeps line breaks in long fields only", () => {
    expect(checkValues(NOTICE, { title: "年末\n年始", body: "1行目\r\n2行目" }, undefined)).toEqual({ ok: true, values: { title: "年末 年始", body: "1行目\n2行目" }, user_fills: [] });
  });

  it("takes only one of the listed choices, written the way the screen writes it", () => {
    const run: RunDef = { ...EXPORT, params: [{ name: "from", label: "公開範囲", kind: "choice", required: true, ask: "", choices: ["全員", "店長 だけ"] }] };
    expect(checkValues(run, { from: "店長だけ" }, undefined)).toEqual({ ok: true, values: { from: "店長 だけ" }, user_fills: [] });
    expect(checkValues(run, { from: "本部" }, undefined)).toEqual({ ok: false, error: "「公開範囲」は、全員／店長 だけ のどれかにしてください。" });
  });

  it("takes true and false for a check mark, nothing else", () => {
    const run: RunDef = { ...EXPORT, params: [{ name: "from", label: "公開する", kind: "bool", required: true, ask: "" }] };
    expect(checkValues(run, { from: false }, undefined)).toEqual({ ok: true, values: { from: false }, user_fills: [] });
    expect(checkValues(run, { from: "はい" }, undefined)).toEqual({ ok: false, error: "「公開する」は true か false にしてください。" });
  });

  it("masked values become user steps", () => {
    const want = { ok: true, values: { title: "連絡先" }, user_fills: ["body"] };
    expect(checkValues(NOTICE, { title: "連絡先", body: "090-1234-5678 まで" }, undefined)).toEqual(want);
    expect(checkValues(NOTICE, { title: "連絡先", body: "*** まで" }, undefined)).toEqual(want);
    expect(checkValues(EXPORT, { from: "2026-11-01", to: "2026-11-30", dept: "a@example.com" }, undefined)).toEqual({ ok: true, values: { from: "2026-11-01", to: "2026-11-30" }, user_fills: ["dept"] });
  });
});

describe("the card", () => {
  it("writes the steps and the values, never the AI's words", () => {
    const p = toClientPlan(plan(EXPORT, { from: "2026-11-01", to: "2026-11-30" }), EXPORT, M_RUN);
    expect(p).toEqual({
      id: "r1",
      title: "日報を CSV で書き出す",
      lines: ["日報の画面を開く", "期間のはじめを「2026年11月1日」にする", "期間のおわりを「2026年11月30日」にする", "［CSV を書き出す］を押す"],
      notes: ["部署: 画面の初めの値のまま"],
      effect: "データは変わりません。",
    });
  });

  it("says when data may change, and which fields are the user's", () => {
    const p = toClientPlan(plan(NOTICE, { title: "年末年始の休業について" }, ["body"]), NOTICE, M_RUN);
    expect(p.lines).toEqual(["お知らせの画面を開く", "［お知らせを作る］を押す", "題名を「年末年始の休業について」にする", "本文を、ご自分で入れる", "［保存する］を押す"]);
    expect(p.notes).toEqual([]);
    expect(p.effect).toBe("最後にデータが変わります。押す前にもう一度確認します。");
    const unsure = { ...NOTICE, effect: "unknown" as const };
    expect(toClientPlan(plan(unsure, { title: "a", body: "b" }), unsure, M_RUN).effect).toBe("データが変わることがあります。押す前にもう一度確認します。");
  });

  it("writes months, check marks, page changes and the user's own steps", () => {
    const run: RunDef = {
      ...NOTICE,
      steps: [
        { page: "reports", target: "", say: "", do: "open" },
        { page: "notices", target: "notices.title", say: "", do: "fill", param: "month" },
        { page: "notices", target: "notices.pub", say: "", do: "check", param: "pub" },
        { page: "notices", target: "notices.top", say: "", do: "check", param: "top" },
        { page: "notices", target: "notices.row", say: "見たい行を押します", do: "user" },
      ],
      params: [
        { name: "month", label: "対象の月", kind: "month", required: true, ask: "" },
        { name: "pub", label: "公開する", kind: "bool", required: true, ask: "" },
        { name: "top", label: "先頭に出す", kind: "bool", required: true, ask: "" },
      ],
      targets: [
        NOTICE.targets[1],
        { id: "notices.pub", page: "notices", label: "公開の印", description: "", kind: "one", locator: { role: "checkbox", name: "公開する" } },
        { id: "notices.top", page: "notices", label: "先頭の印", description: "", kind: "one", locator: { role: "checkbox", name: "先頭に出す" } },
        { id: "notices.row", page: "notices", label: "一覧の［見る］", description: "", kind: "scope", locator: { role: "button", name: "見る" } },
      ],
    };
    expect(toClientPlan(plan(run, { month: "2026-11", pub: true, top: false }), run, M_RUN).lines).toEqual([
      "日報の画面を開く", "お知らせの画面を開く", "対象の月を「2026年11月」にする", "「公開する」に印を付ける", "「先頭に出す」の印を外す", "一覧の［見る］を、ご自分で操作する",
    ]);
  });
});

describe("what the widget gets", () => {
  it("carries each step's place and value, and stops before the last press when data may change", () => {
    const run = toClientRun(plan(NOTICE, { title: "年末", body: "休みます" }), NOTICE, M_RUN);
    expect(run).toMatchObject({ run_id: "run-1", id: "create_notice", title: "お知らせを作る", download: false });
    expect(run.steps.map((s) => [s.do, s.advance, s.value, s.commit])).toEqual([
      ["click", "click", undefined, undefined],
      ["fill", "next", "年末", undefined],
      ["fill", "next", "休みます", undefined],
      ["click", "click", undefined, true],
    ]);
    expect(run.steps[1]).toEqual({
      page: { id: "notices", name: "お知らせ" }, target: { id: "notices.title", label: "題名の欄", kind: "one", locator: { role: "textbox", name: "題名" } },
      say: "題名を入れます", advance: "next", do: "fill", value: "年末", shown: { label: "題名", value: "年末" },
    });
    const unsure = { ...NOTICE, effect: "unknown" as const };
    expect(toClientRun(plan(unsure, { title: "a", body: "b" }), unsure, M_RUN).steps.at(-1)!.commit).toBe(true);
  });

  it("asks for no second look when nothing changes, and leaves out conditions that stay as they are", () => {
    const run = toClientRun(plan(EXPORT, { from: "2026-11-01", to: "2026-11-30" }), EXPORT, M_RUN);
    expect(run.download).toBe(true);
    expect(run.steps.map((s) => s.target.id)).toEqual(["reports.from", "reports.to", "reports.csv"]);
    expect(run.steps.some((s) => s.commit)).toBe(false);
    expect(run.steps[0].shown).toEqual({ label: "期間のはじめ", value: "2026年11月1日" });
  });

  it("says where the screen reads data, so that the next step waits for it", () => {
    const slow: RunDef = { ...EXPORT, steps: EXPORT.steps.map((s, i) => (i === 1 ? { ...s, loads: 2 } : s)) };
    expect(toClientRun(plan(slow, { from: "2026-11-01", to: "2026-11-30" }), slow, M_RUN).steps.map((s) => s.loads)).toEqual([undefined, 2, undefined]);
  });

  it("hands a field left to the user over, without a value", () => {
    const run = toClientRun(plan(NOTICE, { title: "年末" }, ["body"]), NOTICE, M_RUN);
    expect(run.steps[2]).toEqual({
      page: { id: "notices", name: "お知らせ" }, target: { id: "notices.body", label: "本文の欄", kind: "one", locator: { role: "textbox", name: "本文" } },
      say: "この欄だけお願いします。", advance: "next", do: "user",
    });
  });

  it("has no last press of its own when the last step is the user's", () => {
    const run: RunDef = { ...NOTICE, steps: [NOTICE.steps[0], { page: "notices", target: "notices.save", say: "押します", do: "user" }] };
    const got = toClientRun(plan(run, {}), run, M_RUN);
    expect(got.steps.at(-1)).toMatchObject({ do: "user", advance: "click", say: "ここはご自分でお願いします。\n押します" });
    expect(got.steps.some((s) => s.commit)).toBe(false);
  });

  it("the by-hand guide has the same steps with the values in words, and reports no misses", () => {
    const g = toSelfGuide(plan(EXPORT, { from: "2026-11-01", to: "2026-11-30" }), EXPORT, M_RUN);
    expect(g).toMatchObject({ id: "export_reports", title: "日報を CSV で書き出す", quiet: true });
    expect(g.steps.map((s) => [s.say, s.advance])).toEqual([
      ["期間のはじめを入れます（2026年11月1日）", "next"],
      ["期間のおわりを入れます（2026年11月30日）", "next"],
      ["［CSV を書き出す］を押します", "click"],
    ]);
    expect(JSON.stringify(g)).not.toContain('"do"');
  });
});

describe("words of careful work", () => {
  it("finds them whatever the width and the spaces", () => {
    for (const s of ["お知らせを 削除する", "申請を取り消す", "申請の取消し", "振り込み先を決める", "請 求 を確定する", "ﾊﾟｽﾜｰﾄﾞを変える", "アカウントを停止する"]) expect(isSensitive(s), s).toBe(true);
    for (const s of ["ＣＳＶを書き出す", "お知らせを作る", "保存する", ""]) expect(isSensitive(s), s).toBe(false);
  });

  it("finds the fields a user fills in alone", () => {
    for (const s of ["メールアドレス", "電 話 番号", "生年月日", "基本時給", "振込口座", "郵便番号"]) expect(isPrivateLabel(s), s).toBe(true);
    for (const s of ["題名", "期間のはじめ", "部署"]) expect(isPrivateLabel(s), s).toBe(false);
  });
});
