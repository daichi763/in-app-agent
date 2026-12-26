import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Manifest } from "../src/contract";
import { findPlaces, guideForAction, loadGuideSet, matchGuide, recordMiss, toClientGuide, type Guide, type Target } from "../src/guides";
import { GUIDES, GUIDES_WITH_RUNS, M, M_RUN } from "./fixtures";

const allPages = M.pages;
const m = (version: string, pages: Manifest["pages"]): Manifest => ({ ...M, version, pages });

type Row = Partial<Guide> & { id: string };
async function put(g: Row, raw: { steps?: string } = {}) {
  const steps = g.steps ?? [{ page: "attendance", target: "attendance.approve", say: "承認したい行の［承認］を押します", advance: "click" }];
  await env.DB.prepare(
    `INSERT OR REPLACE INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, learned_version, learned_at, verified_version, status_at, updated_at)
     VALUES ('shiftnote', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 1, 1)`,
  )
    .bind(
      g.id,
      g.title ?? `題名 ${g.id}`,
      JSON.stringify(g.phrases ?? []),
      raw.steps ?? JSON.stringify(steps),
      JSON.stringify(g.pages ?? [...new Set(steps.map((s) => s.page))]),
      g.related_action ?? null,
      g.status ?? "approved",
      g.verified_version ?? "v1",
    )
    .run();
}
async function putTarget(t: Target) {
  await env.DB.prepare("INSERT OR REPLACE INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', ?, ?, ?, ?, ?, ?)")
    .bind(t.id, t.page, t.label, t.description, t.kind, JSON.stringify(t.locator))
    .run();
}

const APPROVE: Target = {
  id: "attendance.approve", page: "attendance", label: "承認ボタン", description: "申請の行の承認ボタン", kind: "scope",
  locator: { role: "button", name: "承認", near: "打刻修正" },
};

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM guides").run();
  await env.DB.prepare("DELETE FROM guide_targets").run();
  await putTarget(APPROVE);
  await putTarget({ id: "shifts.contact", page: "shifts", label: "候補者に連絡ボタン", description: "", kind: "scope", locator: { role: "button", name: "候補者に連絡" } });
  await put({ id: "ok", related_action: "approve_time_corrections" });
  await put({ id: "a_draft", status: "draft" });
  await put({ id: "b_broken", status: "broken" });
  await put({ id: "c_disabled", status: "disabled" });
  await put({ id: "d_old", verified_version: "v0" });
  await put({ id: "e_missing", steps: [{ page: "attendance", target: "attendance.nothing", say: "x", advance: "click" }] });
});

it("offers only approved guides verified on this manifest version, with every target present", async () => {
  const set = await loadGuideSet(env, "shiftnote", m("v1", allPages));
  expect(set.guides.map((g) => g.id)).toEqual(["ok"]);
  expect(set.targets.get("attendance.approve")).toEqual(APPROVE);
});

it("drops guides whose pages the user cannot see", async () => {
  const set = await loadGuideSet(env, "shiftnote", m("v1", allPages.filter((p) => p.id !== "attendance")));
  expect(set.guides.map((g) => g.id)).not.toContain("ok"); // "ok" uses attendance
});

it("drops a guide whose step names a target on another page", async () => {
  await put({ id: "f_other_page", steps: [{ page: "attendance", target: "shifts.contact", say: "x", advance: "click" }] });
  const set = await loadGuideSet(env, "shiftnote", m("v1", allPages));
  expect(set.guides.map((g) => g.id)).toEqual(["ok"]);
});

it("a careful guide the user asked for in words says first that Mimo only shows where", () => {
  const LEAD = "大切な操作のため、場所のご案内だけします。";
  const of = (id: string, over: Partial<Guide> = {}): Guide => ({ ...GUIDES_WITH_RUNS.guides.find((g) => g.id === id)!, ...over });
  const asked = (g: Guide) => toClientGuide(g, GUIDES_WITH_RUNS, M_RUN, { asked: true });
  expect(asked(of("delete_notice")).lead).toBe(LEAD);
  expect(asked(of("create_notice"))).not.toHaveProperty("lead");
  // A card's 「自分で操作する」: the user chose to do it, so there is nothing to explain.
  expect(toClientGuide(of("delete_notice"), GUIDES_WITH_RUNS, M_RUN)).not.toHaveProperty("lead");
  // The operator allowed Mimo to do this one, whatever its title sounds like.
  expect(asked(of("export_reports", { title: "請求前チェックを CSV で書き出す" }))).not.toHaveProperty("lead");
});

it("builds the widget's shape with page names and paths from the manifest", async () => {
  const pages = allPages.map((p) => ({ ...p, path: `#${p.id}` }));
  const manifest = m("v1", pages);
  const set = await loadGuideSet(env, "shiftnote", manifest);
  const g = set.guides[0];
  const c = toClientGuide(g, set, manifest);
  expect(c.id).toBe("ok");
  expect(c.title).toBe("題名 ok");
  expect(c.steps[0]).toEqual({
    page: { id: "attendance", name: "勤怠", path: "#attendance" },
    target: { id: "attendance.approve", label: "承認ボタン", kind: "scope", locator: { role: "button", name: "承認", near: "打刻修正" } },
    say: "承認したい行の［承認］を押します",
    advance: "click",
  });
  expect(c).not.toHaveProperty("status");
  expect(c).not.toHaveProperty("point");
});

it("finds the guide for an action", async () => {
  const set = await loadGuideSet(env, "shiftnote", m("v1", allPages));
  expect(guideForAction(set, "approve_time_corrections")?.id).toBe("ok");
  expect(guideForAction(set, "dismiss")).toBeUndefined();
});

it("ignores broken JSON in a row instead of failing the turn", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  await put({ id: "g_bad_json" }, { steps: "{" });
  const set = await loadGuideSet(env, "shiftnote", m("v1", allPages));
  expect(set.guides.map((g) => g.id)).toEqual(["ok"]);
  expect(err).toHaveBeenCalled();
  err.mockRestore();
});

it("finds places by the words of a query in their label, description and page name", () => {
  expect(findPlaces("従業員 検索", GUIDES, M)[0].target_id).toBe("employees.search");
  expect(findPlaces("承認、打刻", GUIDES, M).map((p) => p.target_id)).toContain("attendance.approve");
  expect(findPlaces("天気", GUIDES, M)).toEqual([]);
  expect(findPlaces("勤怠", GUIDES, M)[0]).toEqual({ target_id: "attendance.approve", label: "承認ボタン", page: "勤怠", description: "打刻修正の申請の行にある承認ボタン" });
});

it("matches a question to a guide by its title or phrases", () => {
  const g = (id: string, title: string, phrases: string[]): Guide => ({ id, title, phrases, steps: [], pages: [], status: "approved", status_at: 0, updated_at: 0 });
  const set = {
    guides: [
      g("approve_corrections", "打刻修正を承認する", ["打刻の申請を通したい", "打刻修正の承認のしかた"]),
      g("contact_candidates", "欠員を候補者に連絡する", ["シフトの穴を埋めたい", "欠員の連絡のしかた"]),
      g("search_employee", "従業員を探す", ["従業員を検索したい", "スタッフを見つけたい"]),
      g("send_reminder", "日報のリマインドを送る", ["日報を催促したい", "未提出の人に知らせたい"]),
    ],
    targets: new Map(),
  };
  expect(matchGuide("打刻修正はどうやって承認しますか？", set)?.id).toBe("approve_corrections");
  expect(matchGuide("日報のリマインドを送りたい", set)?.id).toBe("send_reminder");
  expect(matchGuide("スタッフを見つけたい", set)?.id).toBe("search_employee");
  expect(matchGuide("今日の天気は？", set)).toBeUndefined();
  expect(matchGuide("承認", set)).toBeUndefined(); // too little to go on
});

describe("misses", () => {
  const H = 60 * 60_000;
  const NOW = Date.UTC(2026, 11, 17, 3);
  const pp = (tenant: string) => ({ app_id: "shiftnote", tenant_id: tenant, user_id: "u0", name: "森", role: "manager", exp: 2e9 });
  const status = async () => (await env.DB.prepare("SELECT status, status_at FROM guides WHERE app_id = 'shiftnote' AND id = 'ok'").first<any>())!;
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM guide_misses").run();
    await env.DB.prepare(
      "INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name, manifest_version) VALUES ('shiftnote', 'http://app.test', 'http://app.test', 'APP_SECRET_SHIFTNOTE', 'v1')",
    ).run();
  });

  it("misses against a guide verified on an older app version do not break it", async () => {
    await env.DB.prepare("UPDATE apps SET manifest_version = 'v2' WHERE app_id = 'shiftnote'").run();
    for (const [i, t] of ["t1", "t2", "t3"].entries()) await recordMiss(env, pp(t), "ok", 0, NOW + i);
    expect((await status()).status).toBe("approved");
  });

  it("one tenant alone never breaks a guide", async () => {
    for (let i = 0; i < 5; i++) expect(await recordMiss(env, pp("t1"), "ok", 0, NOW + i)).toBe("ok");
    expect((await status()).status).toBe("approved");
  });

  it("3 misses in a day from 2 tenants break it; misses before a re-approval do not count", async () => {
    await recordMiss(env, pp("t1"), "ok", 0, NOW);
    await recordMiss(env, pp("t1"), "ok", 0, NOW + 1);
    expect((await status()).status).toBe("approved");
    await recordMiss(env, pp("t2"), "ok", 0, NOW + 2);
    expect(await status()).toEqual({ status: "broken", status_at: NOW + 2 });
    // the admin puts it back in use
    await env.DB.prepare("UPDATE guides SET status = 'approved', status_at = ? WHERE app_id = 'shiftnote' AND id = 'ok'").bind(NOW + 3).run();
    await recordMiss(env, pp("t3"), "ok", 0, NOW + 4);
    expect((await status()).status).toBe("approved");
  });

  it("misses older than a day do not count", async () => {
    await recordMiss(env, pp("t1"), "ok", 0, NOW - 25 * H);
    await recordMiss(env, pp("t2"), "ok", 0, NOW - 25 * H);
    await recordMiss(env, pp("t1"), "ok", 0, NOW);
    expect((await status()).status).toBe("approved");
  });

  it("says when the guide is unknown or the step is out of range", async () => {
    expect(await recordMiss(env, pp("t1"), "nope", 0, NOW)).toBe("unknown");
    expect(await recordMiss(env, pp("t1"), "ok", 1, NOW)).toBe("bad_step"); // "ok" has one step
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM guide_misses").first<any>()).n).toBe(0);
  });

  it("only an approved guide can be broken", async () => {
    for (const [i, t] of ["t1", "t2", "t3"].entries()) await recordMiss(env, pp(t), "a_draft", 0, NOW + i);
    expect((await env.DB.prepare("SELECT status FROM guides WHERE id = 'a_draft'").first<any>()).status).toBe("draft");
  });
});
