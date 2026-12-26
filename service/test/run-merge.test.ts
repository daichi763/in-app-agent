import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Guide, Target } from "../src/guides";
import type { Draft } from "../src/learn-draft";
import { applyLearning, type CheckResult } from "../src/learn-merge";
import type { RunDraft } from "../src/run-draft";
import type { RunOutcome } from "../src/run-effect";
import { applyRuns, foundInReplay, planReplays, storedRuns, wantsNext, type Replays, type RunResult, type StoredRun } from "../src/run-merge";
import { adminRun, adminRunUpdate, loadRuns, type RunDef, type RunEffect } from "../src/runs";
import { EXPORT, M_RUN, NOTICE } from "./fixtures";

const NOW = 5000;
const AGAIN = "新しい版で変わったため、もう一度許可してください。";
const draft = ({ guide_id, steps, params, targets }: RunDef): RunDraft => ({ guide_id, steps, params, targets });
const CSV = draft(EXPORT);
const SAVE = draft(NOTICE);
/** The same work drafted anew: other words, one step less. */
const newer = (r: RunDraft): RunDraft => ({ ...r, steps: r.steps.slice(1).map((s) => ({ ...s, say: `新しい${s.say}` })) });

const did = (source: RunResult["source"], run: RunDraft, effect: RunEffect, over: Partial<RunOutcome> = {}, found: Target[] = run.targets): RunResult => ({
  guide_id: run.guide_id,
  source,
  run,
  outcome: { effect, reason: effect === "none" ? "4 番目の段: 場所が見つかりません" : null, steps: run.steps, params: run.params, download: false, warned: false, ...over },
  found,
});

async function putGuide(id: string, status: Guide["status"] = "approved", title = `題名 ${id}`) {
  await env.DB.prepare(
    `INSERT INTO guides (app_id, id, title, phrases, steps, pages, status, learned_version, learned_at, verified_version, status_at, updated_at)
     VALUES ('shiftnote', ?, ?, '[]', '[{"page":"notices","target":"notices.create","say":"押します","advance":"click"}]', '["notices"]', ?, 'v1', 1, 'v1', 1, 1)`,
  )
    .bind(id, title, status)
    .run();
}
async function putRun(r: RunDraft, over: { effect?: RunEffect; allowed?: 0 | 1; warned?: 0 | 1; reason?: string } = {}) {
  await env.DB.prepare(
    `INSERT INTO guide_runs (app_id, guide_id, steps, params, targets, effect, download, warned, reason, verified_version, allowed, updated_at)
     VALUES ('shiftnote', ?, ?, ?, ?, ?, 0, ?, ?, 'v1', ?, 1)`,
  )
    .bind(r.guide_id, JSON.stringify(r.steps), JSON.stringify(r.params), JSON.stringify(r.targets), over.effect ?? "view", over.warned ?? 0, over.reason ?? null, over.allowed ?? 0)
    .run();
}
const row = async (id: string) => {
  const r = await env.DB.prepare("SELECT * FROM guide_runs WHERE app_id = 'shiftnote' AND guide_id = ?").bind(id).first<any>();
  return r && { ...r, steps: JSON.parse(r.steps), params: JSON.parse(r.params), targets: JSON.parse(r.targets) };
};
const guidesNow = async () => JSON.stringify([(await env.DB.prepare("SELECT * FROM guides ORDER BY id").all()).results, (await env.DB.prepare("SELECT * FROM guide_targets ORDER BY id").all()).results]);
const save = (results: RunResult[], bad: { guide_id: string; reason: string }[] = []) => applyRuns(env, "shiftnote", "v2", results, bad, NOW);

beforeEach(async () => {
  for (const t of ["guides", "guide_targets", "guide_runs"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  for (const t of NOTICE.targets) {
    await env.DB.prepare("INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', ?, ?, ?, '', ?, ?)").bind(t.id, t.page, t.label, t.kind, JSON.stringify(t.locator)).run();
  }
});

describe("which runs are replayed", () => {
  const g = (id: string, status: Guide["status"] = "approved"): Guide => ({ id, title: id, phrases: [], steps: [], pages: [], status, status_at: 0, updated_at: 0 });
  const kept = (r: RunDraft, allowed: boolean, effect: RunEffect = "view"): StoredRun => ({ ...r, effect, allowed, warned: false });
  const drafted = (runs: RunDraft[], guides: string[] = []): Draft => ({ targets: [], guides: guides.map((id) => ({ id, title: id, phrases: [], steps: [], related_action: null })), runs, bad_runs: [] });
  const order = (r: Replays[]) => Object.fromEntries(r.map((e) => [e.guide_id, e.tries.map((t) => t.source).join(" ")]));

  it("an allowed run goes first, any other after the new draft", () => {
    const r = planReplays([kept(CSV, true), kept(SAVE, false)], drafted([newer(CSV), newer(SAVE)]), [g("export_reports"), g("create_notice")]);
    expect(order(r)).toEqual({ export_reports: "stored draft", create_notice: "draft stored" });
    expect(r.find((e) => e.guide_id === "export_reports")!.tries.map((t) => t.run)).toEqual([CSV, newer(CSV)]);
    expect(order(planReplays([kept(CSV, true)], drafted([SAVE]), [g("export_reports")]))).toEqual({ export_reports: "stored", create_notice: "draft" });
    expect(order(planReplays([kept(CSV, true)], null, [g("export_reports")]))).toEqual({ export_reports: "stored" });
  });

  it("a guide set aside gets no replay and no row", async () => {
    expect(planReplays([kept(CSV, true)], drafted([newer(CSV), SAVE]), [g("export_reports", "disabled"), g("create_notice", "disabled")])).toEqual([]);
    await putGuide("create_notice", "disabled");
    expect(await save([did("draft", SAVE, "change")], [{ guide_id: "create_notice", reason: "形が違います。" }])).toEqual({ runs: 0, runs_none: 0, runs_lost: 0 });
    expect(await row("create_notice")).toBeNull();
  });

  it("an old run nobody can use is left alone until its guide is drafted again", () => {
    for (const s of ["draft", "broken"] as const) {
      expect(planReplays([kept(CSV, false)], drafted([]), [g("export_reports", s)])).toEqual([]);
      expect(order(planReplays([kept(CSV, false)], drafted([], ["export_reports"]), [g("export_reports", s)]))).toEqual({ export_reports: "stored" });
    }
    expect(planReplays([kept(CSV, true)], drafted([]), [])).toEqual([]);
  });

  it("the draft is tried only when the stored run does not do", () => {
    const entry = (allowed: boolean, effect: RunEffect = "view") => planReplays([kept(CSV, allowed, effect)], drafted([newer(CSV)]), [g("export_reports")])[0];
    const yes = entry(true);
    expect(wantsNext(yes, [])).toBe(true);
    expect(wantsNext(yes, [did("stored", CSV, "view")])).toBe(false);
    expect(wantsNext(entry(true, "change"), [did("stored", CSV, "change")])).toBe(false);
    for (const now of [did("stored", CSV, "none"), did("stored", CSV, "change"), did("stored", CSV, "unknown"), did("stored", CSV, "view", { steps: newer(CSV).steps }), did("stored", CSV, "view", { warned: true })]) {
      expect(wantsNext(yes, [now])).toBe(true);
      expect(wantsNext(yes, [now, did("draft", newer(CSV), "none")])).toBe(false);
    }
    const no = entry(false);
    expect(wantsNext(no, [did("draft", newer(CSV), "unknown")])).toBe(false);
    expect(wantsNext(no, [did("draft", newer(CSV), "none")])).toBe(true);
    expect(wantsNext(no, [did("draft", newer(CSV), "none"), did("stored", CSV, "none")])).toBe(false);
    expect(wantsNext(yes, [did("stored", SAVE, "view")])).toBe(true); // another guide's
    expect(wantsNext(planReplays([], drafted([SAVE]), [])[0], [did("draft", SAVE, "none")])).toBe(false);
  });
});

describe("what becomes of a run", () => {
  it("a guide in use gets a run beside it and stays exactly the same", async () => {
    await putGuide("create_notice");
    const before = await guidesNow();
    expect(await save([did("draft", SAVE, "change", { download: true, warned: true })])).toEqual({ runs: 1, runs_none: 0, runs_lost: 0 });
    expect(await guidesNow()).toBe(before);
    expect(await row("create_notice")).toEqual({
      app_id: "shiftnote", guide_id: "create_notice", steps: SAVE.steps, params: SAVE.params, targets: SAVE.targets,
      effect: "change", download: 1, warned: 1, reason: null, verified_version: "v2", allowed: 0, updated_at: NOW,
    });
  });

  it("what learning saw is kept, not what was drafted", async () => {
    await putGuide("create_notice");
    const steps = SAVE.steps.map((s) => ({ ...s, do: "user" as const }));
    await save([did("draft", SAVE, "unknown", { steps, params: [], reason: "ブラウザの確認の小窓が出ました" })]);
    expect(await row("create_notice")).toMatchObject({ steps, params: [], effect: "unknown", reason: "ブラウザの確認の小窓が出ました" });
  });

  it("an allowed run that still works keeps its permission on the new version", async () => {
    await putGuide("export_reports");
    // Meanwhile the operator changed a question, and one field now takes several lines.
    const asked = { ...CSV, params: CSV.params.map((p) => ({ ...p, ask: `直した${p.ask}` })) };
    await putRun(asked, { allowed: 1, warned: 1 });
    const seen = CSV.params.map((p) => (p.name === "dept" ? { ...p, long: true as const } : p));
    expect(await save([did("stored", CSV, "view", { download: true, warned: true, params: seen })])).toEqual({ runs: 1, runs_none: 0, runs_lost: 0 });
    expect(await row("export_reports")).toMatchObject({
      allowed: 1, effect: "view", verified_version: "v2", download: 1, warned: 1, reason: null, updated_at: NOW, steps: CSV.steps, targets: CSV.targets,
      params: asked.params.map((p) => (p.name === "dept" ? { ...p, long: true } : p)),
    });
    expect([...(await loadRuns(env, "shiftnote", { ...M_RUN, version: "v2" })).keys()]).toEqual(["export_reports"]);
  });

  it("reading data more or less often is no other way of doing it, and the newest count is kept", async () => {
    await putGuide("export_reports");
    const loads = (n?: number) => CSV.steps.map((s, i) => (i || !n ? s : { ...s, loads: n }));
    for (const [was, now] of [[1, 2], [undefined, 1], [2, undefined]]) {
      const stored = { ...CSV, steps: loads(was) };
      await env.DB.prepare("DELETE FROM guide_runs").run();
      await putRun(stored, { allowed: 1 });
      expect(await save([did("stored", stored, "view", { steps: loads(now) })])).toEqual({ runs: 1, runs_none: 0, runs_lost: 0 });
      expect(await row("export_reports")).toMatchObject({ allowed: 1, reason: null, steps: loads(now) });
    }
  });

  it("a permission taken back while learning ran is not given again", async () => {
    await putGuide("export_reports");
    await putRun(CSV);
    expect(await save([did("stored", CSV, "view")])).toEqual({ runs: 1, runs_none: 0, runs_lost: 0 });
    expect(await row("export_reports")).toMatchObject({ allowed: 0, effect: "view", verified_version: "v2", reason: null });
  });

  it.each<[string, RunResult[], Record<string, unknown>]>([
    ["it may change something now", [did("stored", CSV, "unknown", { reason: "押したあとも小窓が残りました" })], { effect: "unknown", steps: CSV.steps, reason: `${AGAIN} 押したあとも小窓が残りました` }],
    ["it changes something now", [did("stored", CSV, "change")], { effect: "change", steps: CSV.steps, reason: AGAIN }],
    ["a step became the user's", [did("stored", CSV, "view", { steps: newer(CSV).steps })], { effect: "view", steps: newer(CSV).steps, reason: AGAIN }],
    ["its page sounds like money now", [did("stored", CSV, "view", { warned: true })], { effect: "view", warned: 1, reason: AGAIN }],
    ["only the new draft works", [did("stored", CSV, "none"), did("draft", newer(CSV), "view")], { effect: "view", steps: newer(CSV).steps, reason: AGAIN }],
    ["it changed, and the new draft works", [did("stored", CSV, "unknown"), did("draft", newer(CSV), "view")], { effect: "view", steps: newer(CSV).steps, reason: AGAIN }],
    ["it changed, and the new draft does not work", [did("stored", CSV, "unknown"), did("draft", newer(CSV), "none")], { effect: "unknown", steps: CSV.steps, reason: AGAIN }],
  ])("a run whose effect or steps changed loses its permission, with the reason: %s", async (_, results, want) => {
    await putGuide("export_reports");
    await putRun(CSV, { allowed: 1 });
    expect(await save(results)).toEqual({ runs: 1, runs_none: 0, runs_lost: 1 });
    expect(await row("export_reports")).toMatchObject({ allowed: 0, verified_version: "v2", ...want });
    expect((await loadRuns(env, "shiftnote", { ...M_RUN, version: "v2" })).size).toBe(0);
  });

  it("a failed replay leaves the guide in use, and says why of the newest", async () => {
    await putGuide("export_reports");
    await putRun(CSV, { allowed: 1 });
    const before = await guidesNow();
    expect(await save([did("stored", CSV, "none"), did("draft", newer(CSV), "none", { reason: "大切な操作です" })])).toEqual({ runs: 0, runs_none: 1, runs_lost: 1 });
    expect(await guidesNow()).toBe(before);
    expect(await row("export_reports")).toMatchObject({ allowed: 0, effect: "none", reason: "大切な操作です", steps: newer(CSV).steps });
  });

  it("the older run is taken when the new draft does not work", async () => {
    await putGuide("export_reports");
    await putRun(CSV);
    await save([did("draft", newer(CSV), "none"), did("stored", CSV, "view")]);
    expect(await row("export_reports")).toMatchObject({ effect: "view", steps: CSV.steps, reason: null, allowed: 0 });
  });

  it("a run whose guide does not exist is dropped", async () => {
    expect(await save([did("draft", SAVE, "change")], [{ guide_id: "ghost", reason: "手順「ghost」がありません。" }])).toEqual({ runs: 0, runs_none: 0, runs_lost: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM guide_runs").first("n")).toBe(0);
  });

  it("a draft that does not hold leaves its reason, but never over a run", async () => {
    for (const id of ["export_reports", "create_notice"]) await putGuide(id);
    await putRun(CSV, { allowed: 1 });
    const bad = (reason: string) => ["create_notice", "export_reports", "create_notice"].map((guide_id, i) => ({ guide_id, reason: i < 2 ? reason : "2つ目" }));
    expect(await save([], bad("段か条件の形が違います。"))).toEqual({ runs: 0, runs_none: 1, runs_lost: 0 });
    expect(await row("export_reports")).toMatchObject({ allowed: 1, effect: "view", verified_version: "v1" });
    expect(await adminRun(env, "shiftnote", "create_notice", NOW)).toEqual({
      effect: "none", reason: "段か条件の形が違います。", allowed: false, warned: false, verified_version: null, download: false, lines: [], params: [], mismatches: 0,
    });
    await save([], bad("条件「x」を使う段がありません。"));
    expect((await row("create_notice")).reason).toBe("条件「x」を使う段がありません。");
    await save([did("draft", SAVE, "change")], bad("だめ"));
    expect(await row("create_notice")).toMatchObject({ effect: "change", reason: null, steps: SAVE.steps });
  });

  it("allowing it again takes the note away, but not what learning was unsure of", async () => {
    await putGuide("export_reports");
    for (const [reason, left] of [[AGAIN, null], [`${AGAIN} 押したあとも小窓が残りました`, "押したあとも小窓が残りました"], ["データを変えたかもしれない通信がありました", "データを変えたかもしれない通信がありました"]] as const) {
      await env.DB.prepare("DELETE FROM guide_runs").run();
      await putRun(CSV, { effect: "unknown", reason });
      expect(await adminRunUpdate(env, "shiftnote", "export_reports", { params: [] }, NOW)).toBe("ok");
      expect((await row("export_reports")).reason).toBe(reason);
      expect(await adminRunUpdate(env, "shiftnote", "export_reports", { allowed: true }, NOW)).toBe("ok");
      expect(await row("export_reports")).toMatchObject({ allowed: 1, reason: left });
    }
  });
});

it("reads the runs there are, without those that cannot be replayed", async () => {
  await putRun(CSV, { allowed: 1, warned: 1 });
  await putRun(SAVE, { effect: "none" });
  await putRun({ guide_id: "empty", steps: [], params: [], targets: [] }, { effect: "none" });
  await putRun({ ...CSV, guide_id: "odd", targets: [] });
  expect(await storedRuns(env, "shiftnote")).toEqual([
    { ...SAVE, effect: "none", allowed: false, warned: false },
    { ...CSV, effect: "view", allowed: true, warned: true },
  ]);
  expect(await storedRuns(env, "other")).toEqual([]);
});

describe("places only a press brings up", () => {
  const [open, title, , button] = NOTICE.targets;
  const BOX = { x: 1, y: 2, w: 3, h: 4 };
  const missed = (...missing: Target[]): CheckResult => ({ ok: false, reason: "2 番目の段: 場所が見つかりません", missing, boxes: { [open.id]: BOX } });
  const steps = [open, title, button].map((t) => ({ page: "notices", target: t.id, say: "押します", advance: "click" as const }));
  const D: Draft = { targets: [open, title, button], guides: [{ id: "g", title: "新しい題名", phrases: [], steps, related_action: null }] };
  const reached = (...found: Target[]) => [did("draft", SAVE, "none", {}, found)];

  it("a place inside a dialog counts as found when a replay reached it", async () => {
    // Another id, the keys in another order: the same place all the same.
    const again: Target = { ...title, id: "other.id", label: "別の名前", locator: { name: title.locator.name, role: title.locator.role } };
    const r = foundInReplay(new Map([["g:approved", missed(title)], ["g:draft", missed(title, button)]]), reached(open, again, button));
    expect([...r]).toEqual([["g:approved", { ok: true, boxes: { [open.id]: BOX } }], ["g:draft", { ok: true, boxes: { [open.id]: BOX } }]]);
    await putGuide("g");
    expect(await applyLearning(env, "shiftnote", "v2", D, r, NOW)).toMatchObject({ kept: 1, broken: 0 });
    await env.DB.prepare("DELETE FROM guides").run();
    await putGuide("h");
    expect(await applyLearning(env, "shiftnote", "v2", { ...D, guides: [{ ...D.guides[0], id: "i" }] }, foundInReplay(new Map([["h:approved", missed(title)], ["i:draft", missed(title)]]), reached(title)), NOW)).toMatchObject({ kept: 1, drafts: 1, unverified: 0 });
    expect((await env.DB.prepare("SELECT id, status, verified_version FROM guides ORDER BY id").all()).results).toEqual([
      { id: "h", status: "approved", verified_version: "v2" },
      { id: "i", status: "draft", verified_version: "v2" },
    ]);
  });

  it("a place no replay reached is still missing", () => {
    const all = new Map([["g:draft", missed(title, button)]]);
    expect(foundInReplay(all, reached(title))).toEqual(all);
    expect(foundInReplay(all, [])).toEqual(all);
    for (const other of [{ ...title, page: "reports" }, { ...title, locator: { ...title.locator, near: "絞り込み" } }, { ...title, locator: { ...title.locator, name: "題名 " } }]) {
      expect(foundInReplay(new Map([["g:draft", missed(title)]]), reached(other))).toEqual(new Map([["g:draft", missed(title)]]));
    }
  });

  it("nothing else that was wrong is forgiven", () => {
    const wrong: CheckResult = { ok: false, reason: "1 番目の段: 場所が1つに絞れません" };
    const fine: CheckResult = { ok: true, boxes: { a: BOX } };
    const all = new Map<string, CheckResult>([["g:draft", wrong], ["g:approved", fine], ["h:draft", missed()]]);
    expect(foundInReplay(all, reached(open, title, button))).toEqual(all);
    expect(foundInReplay(new Map<string, CheckResult>([["g:draft", wrong], ["g:approved", fine]]), null)).toEqual(new Map<string, CheckResult>([["g:draft", wrong], ["g:approved", fine]]));
  });

  it("when nothing could be pressed, a guide in use is not called broken for it", async () => {
    await putGuide("g");
    await putGuide("h");
    const before = await env.DB.prepare("SELECT * FROM guides WHERE id = 'g'").first();
    const r = foundInReplay(new Map([["g:approved", missed(title)], ["g:approved_with_draft_places", missed(title)], ["g:draft", missed(title)], ["h:approved", { ok: false, reason: "1 番目の段: 場所が見つかりません" }], ["i:draft", missed(title)]]), null);
    const moved = { ...D, targets: D.targets.map((t) => ({ ...t, locator: { ...t.locator, near: "動いた" } })), guides: [D.guides[0], { ...D.guides[0], id: "i" }] };
    const places = async () => (await env.DB.prepare("SELECT id, locator FROM guide_targets WHERE id = 'notices.create'").all()).results;
    const at = await places();
    expect(await applyLearning(env, "shiftnote", "v2", moved, r, NOW)).toMatchObject({ kept: 0, updated_places: 0, broken: 1, drafts: 0, unverified: 1 });
    expect(await places()).toEqual(at);
    expect(await env.DB.prepare("SELECT * FROM guides WHERE id = 'g'").first()).toEqual(before);
    expect(await env.DB.prepare("SELECT status, verified_version, note FROM guides WHERE id = 'i'").first()).toEqual({ status: "draft", verified_version: null, note: "2 番目の段: 場所が見つかりません" });
    expect(await env.DB.prepare("SELECT status FROM guides WHERE id = 'h'").first("status")).toBe("broken");
  });
});
