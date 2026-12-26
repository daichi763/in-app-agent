import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import type { AppRecord } from "../src/apps";
import { signPassport } from "../src/auth";
import type { Env, Manifest } from "../src/contract";
import { LearnError, LearnRetry, type Draft, type Drafted } from "../src/learn-draft";
import { defaultLearnModel, LEARN_TEXT, learnStep, type LearnDeps, type LearnPort } from "../src/learn-run";
import { listRuns, saveLearnAccount, type LearnAccount } from "../src/learn-store";
import { M } from "./fixtures";

const NOW = Date.UTC(2026, 11, 17, 3);
const MAN: Manifest = { ...M, version: "v7", pages: M.pages.slice(1, 4).map((p) => ({ ...p, path: `#${p.id}` })) }; // attendance, shifts, reports
const ACCOUNT: LearnAccount = { app_id: "shiftnote", login_url: "http://app.test/login", tenant_id: "learn", user_id: "learner", token_path: "/mimo/token", login_fields: null, model: null, cap_yen: 3000 };
const E = { ...env, ANTHROPIC_API_KEY: "k", LEARN_LOGIN_SHIFTNOTE: '{"id":"learner@example.com","password":"p"}' } as Env;
const DRAFT: Draft = {
  targets: [{ id: "attendance.approve", page: "attendance", label: "承認ボタン", description: "", kind: "scope", locator: { role: "button", name: "承認" } }],
  guides: [{ id: "approve", title: "承認する", phrases: [], related_action: null, steps: [{ page: "attendance", target: "attendance.approve", say: "［承認］を押します", advance: "click" }] }],
};
const passportFor = (tenant_id: string, user_id = "learner") =>
  signPassport({ app_id: "shiftnote", tenant_id, user_id, name: "学習用", role: "manager", exp: Math.floor(Date.now() / 1000) + 600 }, "test-shiftnote-secret");

type Log = { opens: number; closes: number; scans: string[]; checks: number; drafts: number; manifests: number };
function deps(over: { passport?: (open: number) => Promise<string>; scanFails?: (path: string, n: number) => boolean; draft?: () => Promise<Drafted>; openFails?: boolean; manifest?: Manifest; places?: (name: string) => number } = {}) {
  const log: Log = { opens: 0, closes: 0, scans: [], checks: 0, drafts: 0, manifests: 0 };
  let scanCalls = 0;
  const port = (): LearnPort => ({
    async open() {
      log.opens++;
      if (over.openFails) throw new LearnRetry(LEARN_TEXT.noBrowser, "launch failed");
    },
    passport: () => (over.passport ? over.passport(log.opens) : passportFor("learn")),
    async scan(path) {
      scanCalls++;
      if (over.scanFails?.(path, scanCalls)) throw new Error("browser crashed");
      log.scans.push(path);
      return { scan: { title: path, items: [] }, jpeg: new Uint8Array([1, 2, 3]), width: 1280, height: 800 };
    },
    async check(_path, targets) {
      log.checks++;
      return targets.map((t) => {
        const n = over.places?.(t.locator.name ?? "") ?? 1;
        return { n, box: n ? { x: 1, y: 2, w: 3, h: 4 } : null };
      });
    },
    async close() {
      log.closes++;
    },
  });
  const d: LearnDeps = {
    port,
    draft: async () => {
      log.drafts++;
      return over.draft ? over.draft() : { draft: DRAFT, usage: [{ input_tokens: 10_000, output_tokens: 2_000 }], model: "claude-opus-5-5" };
    },
    app: () => ({
      manifest: async () => (log.manifests++, over.manifest ?? MAN),
      helpSearch: async () => [{ title: "承認のしかた", body: "勤怠の画面で承認します。" }],
    }),
    now: () => NOW,
  };
  return { d, log };
}
async function runAll(e: Env, d: LearnDeps, max = 30) {
  for (let i = 0; i < max; i++) if ((await learnStep(e, d, "shiftnote")) === "idle") return i;
  throw new Error("did not finish");
}
const run = async () => (await listRuns(env, "shiftnote"))[0];
async function queue(trigger = "manual", version: string | null = null) {
  await env.DB.prepare("INSERT INTO learn_runs (app_id, trigger, version, status, created_at) VALUES ('shiftnote', ?, ?, 'queued', ?)").bind(trigger, version, NOW).run();
}

beforeEach(async () => {
  for (const t of ["learn_accounts", "learn_runs", "learn_shots", "guides", "guide_targets"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  const app: AppRecord = { app_id: "shiftnote", base_url: "http://app.test", origin: "http://app.test", secret_name: "APP_SECRET_SHIFTNOTE" };
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name) VALUES (?, ?, ?, ?)").bind(app.app_id, app.base_url, app.origin, app.secret_name).run();
  await saveLearnAccount(env, ACCOUNT, NOW);
});

it("learns every page, drafts once, checks, and saves", async () => {
  await queue();
  const { d, log } = deps();
  expect(await learnStep(E, d, "shiftnote")).toBe("more");
  expect((await run()).status).toBe("running");
  await runAll(E, d);
  expect(log.scans).toEqual(["#attendance", "#shifts", "#reports"]);
  expect(log.drafts).toBe(1);
  expect(log.manifests).toBe(1);
  expect(log.opens).toBe(log.closes);
  const r = await run();
  expect(r).toMatchObject({ status: "done", version: "v7", error: null });
  expect(r.cost_yen).toBeGreaterThan(0);
  expect(JSON.parse(r.summary!)).toMatchObject({ drafts: 1 });
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM learn_shots").first<any>()).n).toBe(3);
  expect(await env.DB.prepare("SELECT status, verified_version FROM guides WHERE id = 'approve'").first()).toEqual({ status: "draft", verified_version: "v7" });
});

it("stops at once when the account is not the learning account", async () => {
  await queue();
  const { d, log } = deps({ passport: () => passportFor("demo", "u0") });
  expect(await learnStep(E, d, "shiftnote")).toBe("idle");
  expect(await run()).toMatchObject({ status: "failed", error: "学習用アカウントではありません。学習を止めました。" });
  expect(log.scans).toEqual([]);
  expect(log.manifests).toBe(0);
  expect(log.drafts).toBe(0);
  expect(log.closes).toBe(1);
});

it("a passport not signed by the app is refused the same way", async () => {
  await queue();
  const forged = await signPassport({ app_id: "shiftnote", tenant_id: "learn", user_id: "learner", name: "x", role: "manager", exp: 2e9 }, "other");
  const { d, log } = deps({ passport: async () => forged });
  await learnStep(E, d, "shiftnote");
  expect(await run()).toMatchObject({ status: "failed", error: "学習用アカウントではありません。学習を止めました。" });
  expect(log.scans).toEqual([]);
});

it("checks the account again in a later stage", async () => {
  await queue();
  const { d, log } = deps({ passport: (open) => (open === 1 ? passportFor("learn") : passportFor("demo", "u0")) });
  await runAll(E, d);
  expect(await run()).toMatchObject({ status: "failed", error: "学習用アカウントではありません。学習を止めました。" });
  expect(log.scans).toEqual(["#attendance"]);
  expect(log.drafts).toBe(0);
});

it("resumes from the stage it stopped at", async () => {
  await queue();
  const { d, log } = deps({ scanFails: (path, n) => path === "#shifts" && n === 2 });
  await learnStep(E, d, "shiftnote"); // attendance
  expect(await learnStep(E, d, "shiftnote")).toBe("more"); // shifts fails
  expect((await run()).attempts).toBe(1);
  await runAll(E, d);
  expect(log.scans).toEqual(["#attendance", "#shifts", "#reports"]);
  expect((await run()).status).toBe("done");
});

it("gives up after three failures in a row", async () => {
  await queue();
  const { d, log } = deps({ draft: async () => Promise.reject(new Error("network")) });
  await runAll(E, d);
  expect(await run()).toMatchObject({ status: "failed", error: "学習の途中で止まりました。" });
  expect(log.drafts).toBe(3);
  expect(log.scans).toHaveLength(3);
});

it("an automatic run stops over the month's cap; a manual run does not", async () => {
  await saveLearnAccount(env, { ...ACCOUNT, cap_yen: 1 }, NOW);
  await env.DB.prepare("INSERT INTO learn_runs (app_id, trigger, status, cost_yen, created_at) VALUES ('shiftnote', 'manual', 'done', 5, ?)").bind(NOW - 1).run();
  await queue("version", "v7");
  const a = deps();
  await runAll(E, a.d);
  expect(await run()).toMatchObject({ status: "failed", error: "今月の学習の上限に達しました。", trigger: "version" });
  expect(a.log.drafts).toBe(0);
  await queue("manual");
  const b = deps();
  await runAll(E, b.d);
  expect(await run()).toMatchObject({ status: "done", trigger: "manual" });
});

it("without an AI key the run fails and the browser is closed", async () => {
  await queue();
  const { d, log } = deps();
  await runAll({ ...E, ANTHROPIC_API_KEY: undefined } as Env, d);
  expect(await run()).toMatchObject({ status: "failed", error: "AI のキーが設定されていません。" });
  expect(log.drafts).toBe(0);
  expect(log.opens).toBe(log.closes);
});

it("needs the login secret", async () => {
  await queue();
  const { d, log } = deps();
  await runAll({ ...E, LEARN_LOGIN_SHIFTNOTE: undefined } as Env, d);
  expect((await run()).error).toMatch(/LEARN_LOGIN_SHIFTNOTE/);
  expect(log.opens).toBe(0);
});

it("only one run at a time: a second queued run waits until the first is done", async () => {
  await queue();
  await queue();
  const { d } = deps();
  await learnStep(E, d, "shiftnote");
  const [second, first] = await listRuns(env, "shiftnote");
  expect([first.status, second.status]).toEqual(["running", "queued"]);
  await runAll(E, d, 60);
  expect((await listRuns(env, "shiftnote")).map((r) => r.status)).toEqual(["done", "done"]);
});

it("defaultLearnModel picks the most capable model of the provider", () => {
  expect(defaultLearnModel("anthropic")).toBe("claude-opus-5-5");
  expect(defaultLearnModel("openai")).toBe("gpt-6.2-sol");
});

// ---------- after the final review ----------

it("a version that arrived during a run is learned right after it, once", async () => {
  await queue();
  await env.DB.prepare("UPDATE apps SET manifest_version = 'v8' WHERE app_id = 'shiftnote'").run();
  const { d } = deps();
  await runAll(E, d);
  const runs = await listRuns(env, "shiftnote");
  expect(runs.map((r) => [r.trigger, r.version, r.status])).toEqual([
    ["version", "v8", "done"],
    ["manual", "v7", "done"],
  ]);
});

it("a stage counts as tried before it runs, so one cut off three times fails the run", async () => {
  await queue();
  let during = -1;
  const { d, log } = deps({
    draft: async () => {
      during = (await run()).attempts;
      return { draft: DRAFT, usage: [], model: "claude-opus-5-5" };
    },
  });
  for (let i = 0; i < 4; i++) await learnStep(E, d, "shiftnote"); // 3 scans, then the draft
  expect(during).toBe(1);
  expect((await run()).attempts).toBe(0);
  await queue();
  const b = deps();
  for (let i = 0; i < 3; i++) await learnStep(E, b.d, "shiftnote");
  await env.DB.prepare("UPDATE learn_runs SET attempts = 3 WHERE status = 'running'").run();
  await learnStep(E, b.d, "shiftnote");
  expect((await listRuns(env, "shiftnote"))[0]).toMatchObject({ status: "failed", error: "学習の途中で止まりました。" });
  expect(b.log.drafts).toBe(0);
  expect(log.drafts).toBe(1);
});

it("a browser that cannot start is tried again later, then the run fails with the reason", async () => {
  await queue();
  const { d, log } = deps({ openFails: true });
  expect(await learnStep(E, d, "shiftnote")).toBe("retry");
  expect(await learnStep(E, d, "shiftnote")).toBe("retry");
  expect(await learnStep(E, d, "shiftnote")).toBe("idle");
  expect(await run()).toMatchObject({ status: "failed", error: "ブラウザ機能を使えませんでした。" });
  expect(log.opens).toBe(3);
});

it("what a failed draft cost is still counted", async () => {
  const spent = { usage: [{ input_tokens: 10_000, output_tokens: 2_000 }], model: "claude-opus-5-5" };
  await queue();
  const a = deps({ draft: async () => Promise.reject(Object.assign(new LearnError("draft_invalid", "形が違います"), { spent })) });
  await runAll(E, a.d);
  const first = await run();
  expect(first).toMatchObject({ status: "failed", error: "形が違います" });
  expect(first.cost_yen).toBeGreaterThan(0);
  await queue();
  const b = deps({ draft: async () => Promise.reject(Object.assign(new Error("network"), { spent })) });
  await runAll(E, b.d);
  const second = await run();
  expect(second.status).toBe("failed");
  expect(second.cost_yen).toBeCloseTo(first.cost_yen * 3, 5);
});

it("a step on a screen without an address fails its check instead of passing on another screen", async () => {
  await env.DB.prepare("INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', 'dashboard.save', 'dashboard', '保存', '', 'one', '{\"role\":\"button\",\"name\":\"保存\"}')").run();
  await env.DB.prepare(
    `INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, verified_version, status_at, updated_at)
     VALUES ('shiftnote', 'dash', '保存する', '[]', '[{"page":"dashboard","target":"dashboard.save","say":"保存","advance":"click"}]', '["dashboard"]', NULL, 'approved', 'v6', 1, 1)`,
  ).run();
  await queue();
  const { d } = deps();
  await runAll(E, d);
  expect(await env.DB.prepare("SELECT status, note FROM guides WHERE id = 'dash'").first()).toEqual({ status: "broken", note: "1 番目の段: 画面のアドレスがないため確かめられません" });
});

it("an app with no screen to open stops before reading anything else", async () => {
  await queue();
  const { d, log } = deps({ manifest: { ...MAN, pages: MAN.pages.map(({ path: _p, ...p }) => p) } });
  await runAll(E, d);
  expect(await run()).toMatchObject({ status: "failed", error: LEARN_TEXT.noPages });
  expect(log.drafts).toBe(0);
});

it("a draft of a guide that already exists, under a new id, does not become a second guide", async () => {
  await env.DB.prepare("INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', 'attendance.approve', 'attendance', '承認ボタン', '', 'scope', '{\"role\":\"button\",\"name\":\"承認\"}')").run();
  await env.DB.prepare(
    `INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, verified_version, status_at, updated_at)
     VALUES ('shiftnote', 'approve0', '承認する', '[]', '[{"page":"attendance","target":"attendance.approve","say":"押します","advance":"click"}]', '["attendance"]', NULL, 'approved', 'v6', 1, 1)`,
  ).run();
  await queue();
  let text = "";
  const { d } = deps();
  const inner = d.draft;
  d.draft = async (p, m, model) => ((text = p.text), inner(p, m, model));
  await runAll(E, d);
  expect(text).toContain("- approve0: 承認する");
  const rows = await env.DB.prepare("SELECT id, status, verified_version FROM guides ORDER BY id").all();
  expect(rows.results).toEqual([{ id: "approve0", status: "approved", verified_version: "v7" }]);
});

// ---------- places only a press brings up ----------

/** A guide on two pages: a button that opens a dialog, the dialog's field and button, then another page. */
const DIALOG: Draft = (() => {
  const place = (page: string, name: string) => ({ id: `${page}.${name}`, page, label: name, description: "", kind: "one" as const, locator: { role: "button" as const, name } });
  const targets = [place("attendance", "open"), place("attendance", "field"), place("attendance", "save"), place("shifts", "list")];
  return { targets, guides: [{ id: "dialog", title: "小窓", phrases: [], related_action: null, steps: targets.map((t) => ({ page: t.page, target: t.id, say: "押します", advance: "click" as const })) }] };
})();
/** The results of the checks, as the run keeps them before it saves. */
async function checked(manifest: Manifest, counts: Record<string, number>) {
  await queue();
  const { d, log } = deps({ manifest, places: (name) => counts[name] ?? 1, draft: async () => ({ draft: DIALOG, usage: [], model: "claude-opus-5-5" }) });
  for (let i = 0; i < 30; i++) {
    await learnStep(E, d, "shiftnote");
    const state = JSON.parse((await env.DB.prepare("SELECT state FROM learn_runs ORDER BY id DESC LIMIT 1").first<string>("state")) ?? "null");
    if (state?.results && Object.keys(state.results).length) return { result: state.results["dialog:draft"], checks: log.checks };
  }
  throw new Error("nothing was checked");
}
const AGREED: Manifest = { ...MAN, allow_run: true };
const BOX1 = { x: 1, y: 2, w: 3, h: 4 };

it("a check names every place it did not see, and keeps the others", async () => {
  expect((await checked(AGREED, { field: 0, save: 0 })).result).toEqual({
    ok: false,
    reason: "2 番目の段: 場所が見つかりません",
    missing: [DIALOG.targets[1], DIALOG.targets[2]],
    boxes: { "attendance.open": BOX1, "shifts.list": BOX1 },
  });
});

it("a place missing as soon as its page opens, or one that fails otherwise, is not left to a press", async () => {
  expect((await checked(AGREED, { open: 0, field: 0 })).result).toEqual({ ok: false, reason: "1 番目の段: 場所が見つかりません" });
  expect((await checked(AGREED, { field: 0, list: 0 })).result).toEqual({ ok: false, reason: "2 番目の段: 場所が見つかりません" });
  expect((await checked(AGREED, { field: 0, save: 2 })).result).toEqual({ ok: false, reason: "2 番目の段: 場所が見つかりません" });
});

it("an app that did not agree is checked as before: the first place not seen ends it", async () => {
  expect(await checked(MAN, { field: 0 })).toEqual({ result: { ok: false, reason: "2 番目の段: 場所が見つかりません" }, checks: 2 });
});
