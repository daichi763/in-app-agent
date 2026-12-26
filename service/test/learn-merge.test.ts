import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import type { ActionDef } from "../src/contract";
import type { Guide, Target } from "../src/guides";
import type { Draft } from "../src/learn-draft";
import { recordMiss } from "../src/guides";
import { alignDraftIds, applyLearning, planChecks, type CheckResult } from "../src/learn-merge";
import { M } from "./fixtures";

const NOW = 5000;
const OLD: Target = { id: "attendance.approve", page: "attendance", label: "承認ボタン", description: "", kind: "scope", locator: { role: "button", name: "承認" } };
const NEW: Target = { ...OLD, locator: { role: "button", name: "承認する" } };
const STEP = { page: "attendance", target: "attendance.approve", say: "承認したい行の［承認］を押します", advance: "click" as const };

async function putGuide(id: string, status: Guide["status"], over: Record<string, unknown> = {}) {
  const g = { title: `題名 ${id}`, phrases: [], steps: [STEP], related_action: null, verified_version: "v1", ...over };
  await env.DB.prepare(
    `INSERT OR REPLACE INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, learned_version, learned_at, verified_version, status_at, updated_at)
     VALUES ('shiftnote', ?, ?, ?, ?, '["attendance"]', ?, ?, 'v1', 1, ?, 1, 1)`,
  )
    .bind(id, g.title, JSON.stringify(g.phrases), JSON.stringify(g.steps), g.related_action, status, g.verified_version)
    .run();
}
async function putTarget(t: Target) {
  await env.DB.prepare("INSERT OR REPLACE INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', ?, ?, ?, ?, ?, ?)")
    .bind(t.id, t.page, t.label, t.description, t.kind, JSON.stringify(t.locator))
    .run();
}
const guide = async (id: string) => (await env.DB.prepare("SELECT * FROM guides WHERE app_id = 'shiftnote' AND id = ?").bind(id).first<any>())!;
const target = async (id: string) => (await env.DB.prepare("SELECT * FROM guide_targets WHERE app_id = 'shiftnote' AND id = ?").bind(id).first<any>())!;
const BOX = { x: 10, y: 20, w: 30, h: 40 };
const pass = (ids = ["attendance.approve"]): CheckResult => ({ ok: true, boxes: Object.fromEntries(ids.map((i) => [i, BOX])) });
const fail = (reason = "1 番目の段: 場所が見つかりません"): CheckResult => ({ ok: false, reason });
const draftOf = (guides: Draft["guides"], targets: Target[] = [NEW]): Draft => ({ targets, guides });
const dg = (id: string, over: Partial<Draft["guides"][0]> = {}): Draft["guides"][0] => ({ id, title: `新しい ${id}`, phrases: ["言い換え"], steps: [STEP], related_action: null, ...over });

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM guides").run();
  await env.DB.prepare("DELETE FROM guide_targets").run();
  await putTarget(OLD);
});

// ---------- the tie to one of Mimo's buttons ----------

const ACTIONS: ActionDef[] = [
  { name: "send_notice", description: "従業員にお知らせ（短い文）を送る。", params: {}, button_label_hint: "本人に連絡する" },
  { name: "approve", description: "打刻修正を承認する", params: {} },
];
const tie = async (id: string) => env.DB.prepare("SELECT related_action, related_label FROM guides WHERE app_id = 'shiftnote' AND id = ?").bind(id).first();

it("a tie is saved with the button's words, for the person who reviews it", async () => {
  const drafts = [dg("a", { related_action: "send_notice" }), dg("b", { related_action: "approve" }), dg("c")];
  await applyLearning(env, "shiftnote", "v2", draftOf(drafts), new Map([["a:draft", pass()], ["b:draft", fail()], ["c:draft", pass()]]), NOW, ACTIONS);
  expect(await tie("a")).toEqual({ related_action: "send_notice", related_label: "本人に連絡する — 従業員にお知らせ（短い文）を送る。" });
  expect(await tie("b")).toEqual({ related_action: "approve", related_label: "打刻修正を承認する" });
  expect(await tie("c")).toEqual({ related_action: null, related_label: null });
});

it("a guide in use keeps its tie, with the button's words of the new version", async () => {
  await putGuide("ok", "approved", { related_action: "send_notice" });
  await putGuide("moved", "approved", { related_action: "approve" });
  await putGuide("gone", "approved", { related_action: "no_longer_there" });
  const r = new Map([["ok:approved", pass()], ["moved:approved", fail()], ["moved:approved_with_draft_places", pass()], ["gone:approved", pass()]]);
  await applyLearning(env, "shiftnote", "v2", draftOf([]), r, NOW, ACTIONS);
  expect(await tie("ok")).toEqual({ related_action: "send_notice", related_label: "本人に連絡する — 従業員にお知らせ（短い文）を送る。" });
  expect(await tie("moved")).toEqual({ related_action: "approve", related_label: "打刻修正を承認する" });
  expect(await tie("gone")).toEqual({ related_action: "no_longer_there", related_label: null });
});

it("a tie a person took off a guide in use does not come back with the next learning", async () => {
  await putGuide("ok", "approved");
  await applyLearning(env, "shiftnote", "v2", draftOf([dg("ok", { related_action: "send_notice" })]), new Map([["ok:approved", pass()], ["ok:draft", pass()]]), NOW, ACTIONS);
  expect(await tie("ok")).toEqual({ related_action: null, related_label: null });
});

it("an approved guide that still works stays approved on the new version", async () => {
  await putGuide("ok", "approved");
  const s = await applyLearning(env, "shiftnote", "v2", draftOf([]), new Map([["ok:approved", pass()]]), NOW);
  expect(s).toEqual({ kept: 1, updated_places: 0, broken: 0, drafts: 0, unverified: 0 });
  expect(await guide("ok")).toMatchObject({ status: "approved", verified_version: "v2", status_at: NOW });
  expect(JSON.parse((await target("attendance.approve")).locator)).toEqual(OLD.locator);
  expect(JSON.parse((await target("attendance.approve")).box)).toEqual(BOX);
});

it("an approved guide takes the draft's places when only those work", async () => {
  await putGuide("ok", "approved");
  const r = new Map([["ok:approved", fail()], ["ok:approved_with_draft_places", pass()]]);
  const s = await applyLearning(env, "shiftnote", "v2", draftOf([]), r, NOW);
  expect(s.updated_places).toBe(1);
  expect(await guide("ok")).toMatchObject({ status: "approved", verified_version: "v2", title: "題名 ok" });
  expect(JSON.parse((await target("attendance.approve")).locator)).toEqual(NEW.locator);
});

it("a broken approved guide is replaced by its passing draft, which waits for review", async () => {
  await putGuide("ok", "approved");
  const r = new Map([["ok:approved", fail()], ["ok:approved_with_draft_places", fail()], ["ok:draft", pass()]]);
  const s = await applyLearning(env, "shiftnote", "v2", draftOf([dg("ok")]), r, NOW);
  expect(s).toMatchObject({ broken: 1, kept: 0 });
  expect(await guide("ok")).toMatchObject({ status: "draft", title: "新しい ok", verified_version: "v2", learned_version: "v2", learned_at: NOW, status_at: NOW });
  expect((await guide("ok")).note).toMatch(/直した下書き/);
});

it("an approved guide that fails everywhere is set aside with the reason", async () => {
  await putGuide("ok", "approved");
  const s = await applyLearning(env, "shiftnote", "v2", draftOf([]), new Map([["ok:approved", fail()]]), NOW);
  expect(s.broken).toBe(1);
  expect(await guide("ok")).toMatchObject({ status: "broken", title: "題名 ok", note: "1 番目の段: 場所が見つかりません", status_at: NOW, verified_version: "v1" });
});

it("an approved guide takes the draft's places even when a set-aside guide uses the same place", async () => {
  await putGuide("off", "disabled");
  await putGuide("ok", "approved");
  const r = new Map([["ok:approved", fail()], ["ok:approved_with_draft_places", pass()]]);
  await applyLearning(env, "shiftnote", "v2", draftOf([]), r, NOW);
  expect(await guide("ok")).toMatchObject({ status: "approved", verified_version: "v2" });
  expect(JSON.parse((await target("attendance.approve")).locator)).toEqual(NEW.locator);
  expect((await guide("off")).status).toBe("disabled");
});

it("a verified draft writes its place even when a set-aside guide uses the same place", async () => {
  await putGuide("off", "disabled");
  await applyLearning(env, "shiftnote", "v2", draftOf([dg("fresh")]), new Map([["fresh:draft", pass()]]), NOW);
  expect(await guide("fresh")).toMatchObject({ status: "draft", verified_version: "v2" });
  expect(JSON.parse((await target("attendance.approve")).locator)).toEqual(NEW.locator);
});

it("misses reported before the relearn do not count after it", async () => {
  await env.DB.prepare("DELETE FROM guide_misses").run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name, manifest_version) VALUES ('shiftnote', 'http://app.test', 'http://app.test', 'APP_SECRET_SHIFTNOTE', 'v2')",
  ).run();
  await putGuide("ok", "approved"); // verified on v1, the app is on v2: misses are recorded but do not break it
  const pp = (t: string) => ({ app_id: "shiftnote", tenant_id: t, user_id: "u0", name: "森", role: "manager", exp: 2e9 });
  await recordMiss(env, pp("t1"), "ok", 0, NOW - 20);
  await recordMiss(env, pp("t2"), "ok", 0, NOW - 10);
  await applyLearning(env, "shiftnote", "v2", draftOf([]), new Map([["ok:approved", pass()]]), NOW);
  await recordMiss(env, pp("t3"), "ok", 0, NOW + 10);
  expect((await guide("ok")).status).toBe("approved");
});

it("a disabled guide is never touched, even if the draft has the same id", async () => {
  await putGuide("off", "disabled");
  const before = await guide("off");
  const r = new Map([["off:draft", pass()]]);
  await applyLearning(env, "shiftnote", "v2", draftOf([dg("off")]), r, NOW);
  expect(await guide("off")).toEqual(before);
  expect(JSON.parse((await target("attendance.approve")).locator)).toEqual(OLD.locator);
});

it("new drafts are saved as drafts, verified or with the reason", async () => {
  await putGuide("old_draft", "draft");
  const r = new Map([["fresh:draft", pass()], ["old_draft:draft", fail("1 番目の段: 場所が1つに絞れません")]]);
  const s = await applyLearning(env, "shiftnote", "v2", draftOf([dg("fresh"), dg("old_draft")]), r, NOW);
  expect(s).toEqual({ kept: 0, updated_places: 0, broken: 0, drafts: 1, unverified: 1 });
  expect(await guide("fresh")).toMatchObject({ status: "draft", verified_version: "v2", note: null, pages: '["attendance"]', learned_version: "v2" });
  expect(await guide("old_draft")).toMatchObject({ status: "draft", verified_version: null, note: "1 番目の段: 場所が1つに絞れません", title: "新しい old_draft" });
  expect(JSON.parse((await target("attendance.approve")).locator)).toEqual(NEW.locator);
});

it("planChecks replays approved guides, tries the draft's places, and skips disabled ids among the drafts", () => {
  const approved: Guide = { id: "ok", title: "t", phrases: [], steps: [STEP], pages: ["attendance"], status: "approved", status_at: 0, updated_at: 0 };
  const disabled: Guide = { ...approved, id: "off", status: "disabled" };
  const pages = M.pages.map((p) => (p.id === "attendance" ? { ...p, path: "#attendance" } : p));
  const items = planChecks({ guides: [approved, disabled], targets: new Map([[OLD.id, OLD]]) }, draftOf([dg("ok"), dg("off"), dg("fresh")]), { ...M, pages });
  expect(items.map((i) => `${i.guide_id}:${i.source}`)).toEqual(["ok:approved", "ok:approved_with_draft_places", "ok:draft", "fresh:draft"]);
  expect(items[0].steps).toEqual([{ page: "attendance", path: "#attendance", target: OLD }]);
  expect(items[1].steps[0].target).toEqual(NEW);
  expect(planChecks({ guides: [approved], targets: new Map([[OLD.id, OLD]]) }, null, M).map((i) => i.source)).toEqual(["approved"]);
});

it("alignDraftIds gives a draft the id of the existing guide with the same title, once", () => {
  const base: Guide = { id: "ok", title: "題名 ok", phrases: [], steps: [STEP], pages: ["attendance"], status: "approved", status_at: 0, updated_at: 0 };
  const existing = [base, { ...base, id: "off", title: "題名 off", status: "disabled" as const }];
  const d = draftOf([dg("new1", { title: "題名 ok" }), dg("new2", { title: " 題名  ok " }), dg("new3", { title: "題名 off" }), dg("ok", { title: "変えた題名" }), dg("fresh")]);
  expect(alignDraftIds(d, existing).guides.map((g) => [g.id, g.title])).toEqual([
    ["ok", "題名 ok"],
    ["off", "題名 off"],
    ["fresh", "新しい fresh"],
  ]);
  expect(alignDraftIds(d, existing).targets).toEqual(d.targets);
});

it("a run follows the guide whose id changed, and there is one for each guide", () => {
  const base: Guide = { id: "ok", title: "題名 ok", phrases: [], steps: [STEP], pages: ["attendance"], status: "approved", status_at: 0, updated_at: 0 };
  const run = (guide_id: string, name = guide_id) => ({ guide_id, steps: [], params: [], targets: [{ ...NEW, label: name }] });
  const d = {
    ...draftOf([dg("new1", { title: "題名 ok" }), dg("new2", { title: "題名 ok" }), dg("fresh")]),
    runs: [run("new1"), run("new2"), run("fresh"), run("known")],
    bad_runs: [{ guide_id: "new2", reason: "a" }, { guide_id: "other", reason: "b" }],
  };
  const r = alignDraftIds(d, [base]);
  expect(r.runs!.map((x) => [x.guide_id, x.targets[0].label])).toEqual([["ok", "new1"], ["fresh", "fresh"], ["known", "known"]]);
  expect(r.bad_runs).toEqual([{ guide_id: "ok", reason: "a" }, { guide_id: "other", reason: "b" }]);
  expect(alignDraftIds(draftOf([dg("fresh")]), [base])).not.toHaveProperty("runs");
});
