import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import type { AppRecord } from "../src/apps";
import { signPassport } from "../src/auth";
import type { Env, Manifest } from "../src/contract";
import { recordManifestVersion, type Role, type Target } from "../src/guides";
import { LearnError, LearnRetry, type Draft, type Drafted, type LearnPrompt, type ScanItem } from "../src/learn-draft";
import { defaultLearnModel, LEARN_TEXT, learnStep, type LearnDeps, type LearnPort } from "../src/learn-run";
import { listRuns, saveLearnAccount, saveShot, type LearnAccount } from "../src/learn-store";
import type { RunDraft } from "../src/run-draft";
import type { ReplayTrace, StepSeen } from "../src/run-effect";
import type { GuideParam, RunStep } from "../src/runs";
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

type Replayed = Parameters<LearnPort["replay"]>[0];
type Looked = Parameters<LearnPort["replay"]>[1];
type Log = {
  opens: number; closes: number; scans: string[]; checks: number; drafts: number; manifests: number;
  /** For each open: whether it was to press. */
  pressing: boolean[]; locks: number; pressed: string[]; replays: { steps: Replayed; look: Looked }[]; prompts: LearnPrompt[]; given: Manifest[];
};
type Over = {
  passport?: (open: number) => Promise<string>; scanFails?: (path: string, n: number) => boolean; draft?: () => Promise<Drafted>; openFails?: (pressing: boolean) => boolean; manifest?: Manifest; places?: (name: string) => number;
  /** What a page's scan lists. */
  buttons?: Record<string, ScanItem[]>;
  lock?: (n: number) => boolean;
  press?: (path: string, name: string) => ScanItem[] | "moved" | null;
  replay?: (steps: Replayed, n: number) => ReplayTrace;
  now?: number;
};
const QUIET: StepSeen = { writes: 0, unsure_writes: 0, reads: 0, download: false, moved: false, popup: false, asked: false, invalid: false, covered: false, heading: "" };
/** A replay that reached every place; last: what its last step did. */
const went = (steps: Replayed, last: Partial<StepSeen>): ReplayTrace => ({
  steps: steps.map((_, i) => (i === steps.length - 1 ? { ...QUIET, ...last } : QUIET)),
  found: steps.flatMap((s) => (s.target ? [s.target] : [])),
  long: [],
});
function deps(over: Over = {}) {
  const log: Log = { opens: 0, closes: 0, scans: [], checks: 0, drafts: 0, manifests: 0, pressing: [], locks: 0, pressed: [], replays: [], prompts: [], given: [] };
  let scanCalls = 0;
  const port = (): LearnPort => {
    // What the real browser must be told, in this order: open to press, then lock, then press.
    let locked = false;
    const mayPress = () => {
      if (!log.pressing.at(-1) || !locked) throw new Error("pressed without stopping the writes");
    };
    return {
      async open(pressing = false) {
        log.opens++;
        log.pressing.push(pressing);
        if (over.openFails?.(pressing)) throw new LearnRetry(LEARN_TEXT.noBrowser, "launch failed");
      },
      passport: () => (over.passport ? over.passport(log.opens) : passportFor("learn")),
      async scan(path) {
        scanCalls++;
        if (over.scanFails?.(path, scanCalls)) throw new Error("browser crashed");
        log.scans.push(path);
        return { scan: { title: path, items: over.buttons?.[path] ?? [] }, jpeg: new Uint8Array([1, 2, 3]), width: 1280, height: 800 };
      },
      async check(_path, targets) {
        log.checks++;
        return targets.map((t) => {
          const n = over.places?.(t.locator.name ?? "") ?? 1;
          return { n, box: n ? { x: 1, y: 2, w: 3, h: 4 } : null };
        });
      },
      async lock() {
        log.locks++;
        locked = over.lock?.(log.locks) ?? true;
        return locked;
      },
      async press(path, item) {
        mayPress();
        log.pressed.push(`${path} ${item.name}`);
        const got = over.press ? over.press(path, item.name) : [];
        if (got === null) return null;
        const items = got === "moved" ? [] : got;
        return { items, moved: got === "moved", jpeg: items.length ? new Uint8Array([4, 5, 6]) : null, width: 1280, height: 800 };
      },
      async replay(steps, look) {
        mayPress();
        log.replays.push({ steps, look });
        return over.replay ? over.replay(steps, log.replays.length) : went(steps, { reads: 1 });
      },
      async close() {
        log.closes++;
      },
    };
  };
  const d: LearnDeps = {
    port,
    draft: async (prompt, m) => {
      log.drafts++;
      log.prompts.push(prompt);
      log.given.push(m);
      return over.draft ? over.draft() : { draft: DRAFT, usage: [{ input_tokens: 10_000, output_tokens: 2_000 }], model: "claude-opus-5-5" };
    },
    app: () => ({
      manifest: async () => (log.manifests++, over.manifest ?? MAN),
      helpSearch: async () => [{ title: "承認のしかた", body: "勤怠の画面で承認します。" }],
    }),
    now: () => over.now ?? NOW,
  };
  return { d, log };
}
async function runAll(e: Env, d: LearnDeps, max = 60) {
  for (let i = 0; i < max; i++) if ((await learnStep(e, d, "shiftnote")) === "idle") return i;
  throw new Error("did not finish");
}
const run = async () => (await listRuns(env, "shiftnote"))[0];
async function queue(trigger = "manual", version: string | null = null) {
  await env.DB.prepare("INSERT INTO learn_runs (app_id, trigger, version, status, created_at) VALUES ('shiftnote', ?, ?, 'queued', ?)").bind(trigger, version, NOW).run();
}

beforeEach(async () => {
  for (const t of ["learn_accounts", "learn_runs", "learn_shots", "guides", "guide_targets", "guide_runs"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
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
  await recordManifestVersion(env, "shiftnote", "v8", NOW + 1);
  const { d } = deps();
  await runAll(E, d);
  const runs = await listRuns(env, "shiftnote");
  expect(runs.map((r) => [r.trigger, r.version, r.status])).toEqual([
    ["version", "v8", "done"],
    ["manual", "v7", "done"],
  ]);
});

it("a version users met only before the run was asked for is not learned after it", async () => {
  // The app was updated to v7 and learned by hand at once: the last user who opened it still met v6.
  await recordManifestVersion(env, "shiftnote", "v6", NOW - 1);
  await queue();
  const { d, log } = deps();
  await runAll(E, d);
  expect((await listRuns(env, "shiftnote")).map((r) => [r.trigger, r.version, r.status])).toEqual([["manual", "v7", "done"]]);
  expect(log.drafts).toBe(1);
});

it("a guide tied to one of Mimo's buttons is saved with the words of that button", async () => {
  await queue();
  const tied: Draft = { ...DRAFT, guides: [{ ...DRAFT.guides[0], related_action: "approve_time_corrections" }] };
  await runAll(E, deps({ draft: async () => ({ draft: tied, usage: [], model: "claude-opus-5-5" }) }).d);
  expect(await env.DB.prepare("SELECT related_action, related_label FROM guides WHERE id = 'approve'").first()).toEqual({ related_action: "approve_time_corrections", related_label: "打刻修正を承認する" });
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
  const { d, log } = deps({ openFails: () => true });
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

// ---------- pressing: only for an app that agreed ----------

const item = (name: string, over: Partial<ScanItem> = {}): ScanItem => ({ role: "button", name, near: "", mark: null, count: 1, box: { x: 0, y: 0, w: 9, h: 9 }, ...over });
const spot = (page: string, role: Role, name: string, kind: Target["kind"] = "one"): Target => ({ id: `${page}.${name}`, page, label: name, description: "", kind, locator: { role, name } });
const step = (t: Target, act: RunStep["do"], param?: string): RunStep => ({ page: t.page, target: t.id, say: `${t.label}の段`, do: act, ...(param && { param }) });
const cond = (name: string, kind: GuideParam["kind"], over: Partial<GuideParam> = {}): GuideParam => ({ name, label: name, kind, required: true, ask: `${name}は？`, ...over });

const [OPEN, TITLE, SAVE, CSV] = [spot("attendance", "button", "作る"), spot("attendance", "textbox", "題名"), spot("attendance", "button", "保存する"), spot("reports", "button", "書き出す")];
const NOTICE_RUN: RunDraft = { guide_id: "notice", steps: [step(OPEN, "click"), step(TITLE, "fill", "title"), step(SAVE, "click")], params: [cond("title", "text")], targets: [OPEN, TITLE, SAVE] };
const EXPORT_RUN: RunDraft = { guide_id: "export", steps: [step(CSV, "click")], params: [], targets: [CSV] };
const guideOf = (id: string, title: string, targets: Target[]): Draft["guides"][number] => ({ id, title, phrases: [], related_action: null, steps: targets.map((t) => ({ page: t.page, target: t.id, say: "押します", advance: "click" })) });
const NOTICE = guideOf("notice", "お知らせを作る", [OPEN, TITLE, SAVE]);
const EXPORT = guideOf("export", "日報を書き出す", [CSV]);
const drafted = (guides: Draft["guides"], runs: RunDraft[], bad_runs: Draft["bad_runs"] = []) => async (): Promise<Drafted> => ({
  draft: { targets: [OPEN, TITLE, SAVE, CSV], guides, runs, bad_runs },
  usage: [],
  model: "claude-opus-5-5",
});
/** A page opens without what only a press brings up. */
const onlyOpened = (name: string) => (name === "題名" || name === "保存する" ? 0 : 1);
const runRow = (id: string) => env.DB.prepare("SELECT effect, reason, allowed, verified_version FROM guide_runs WHERE guide_id = ?").bind(id).first();
const summary = async () => JSON.parse((await run()).summary!);
async function inUse(g: Draft["guides"][number], targets: Target[], r?: RunDraft, allowed = 1) {
  for (const t of targets) await env.DB.prepare("INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', ?, ?, ?, '', ?, ?)").bind(t.id, t.page, t.label, t.kind, JSON.stringify(t.locator)).run();
  await env.DB.prepare(
    `INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, verified_version, status_at, updated_at) VALUES ('shiftnote', ?, ?, '[]', ?, ?, NULL, 'approved', 'v6', 1, 1)`,
  ).bind(g.id, g.title, JSON.stringify(g.steps), JSON.stringify([...new Set(g.steps.map((s) => s.page))])).run();
  if (r)
    await env.DB.prepare("INSERT INTO guide_runs (app_id, guide_id, steps, params, targets, effect, verified_version, allowed, updated_at) VALUES ('shiftnote', ?, ?, ?, ?, 'change', 'v6', ?, 1)")
      .bind(r.guide_id, JSON.stringify(r.steps), JSON.stringify(r.params), JSON.stringify(r.targets), allowed)
      .run();
}

it("an app that did not agree is learned as before: nothing is pressed", async () => {
  await queue();
  const { d, log } = deps({ buttons: { "#attendance": [item("作る")] } });
  expect(await runAll(E, d)).toBe(5); // three pages, the draft, the checks; the sixth call saves and says idle
  expect([log.locks, log.pressed, log.replays, log.pressing]).toEqual([0, [], [], [false, false, false, false]]);
  expect(log.prompts[0].text).not.toContain("押すと出る場所");
  expect(Object.keys(await summary())).toEqual(["kept", "updated_places", "broken", "drafts", "unverified"]);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM guide_runs").first<any>()).n).toBe(0);
});

it("explores each page, then drafts with what it found, then replays", async () => {
  await queue();
  const { d, log } = deps({
    manifest: AGREED,
    buttons: { "#attendance": [item("作る"), item("題名", { role: "textbox" })], "#reports": [item("書き出す"), item("一覧へ")] },
    press: (_path, name) => (name === "作る" ? [item("題名", { role: "textbox" }), item("保存する")] : name === "一覧へ" ? "moved" : []),
    places: onlyOpened,
    draft: drafted([NOTICE, EXPORT], [NOTICE_RUN, EXPORT_RUN], [{ guide_id: "nothing", reason: "段がありません。" }]),
    replay: (steps) => went(steps, steps.length > 1 ? { writes: 1 } : { reads: 1 }),
  });
  await runAll(E, d);
  expect(await run()).toMatchObject({ status: "done", error: null });
  expect(log.pressed).toEqual(["#attendance 作る", "#reports 書き出す", "#reports 一覧へ"]);
  // The page without a button is not opened again.
  expect([log.pressing, log.opens === log.closes, log.locks]).toEqual([[false, false, false, true, true, false, true, true], true, 4]);
  // What came up reaches the AI, with its picture behind those of the pages.
  expect(log.prompts[0].text).toContain("### 画面 attendance で［作る］（button）を押したあと（画面写真 4 枚目）");
  expect(log.prompts[0].text).toContain('{"role":"button","name":"保存する"');
  expect(log.prompts[0].text).not.toContain("［一覧へ］（button）を押したあと");
  expect(log.prompts[0].images.map((i) => i.data)).toEqual(["AQID", "AQID", "AQID", "BAUG"]);
  expect((await env.DB.prepare("SELECT page, version FROM learn_shots WHERE instr(page, '~') > 0").all()).results).toEqual([{ page: "attendance~1", version: "v7" }]);
  // The runs are gone through once each, and saved beside their guides.
  expect(log.replays.map((r) => r.steps.map((s) => [s.path, s.do, s.target?.id, s.param, s.value]))).toEqual([
    [["#attendance", "click", "attendance.作る", undefined, undefined], ["#attendance", "fill", "attendance.題名", "title", "テスト"], ["#attendance", "click", "attendance.保存する", undefined, undefined]],
    [["#reports", "click", "reports.書き出す", undefined, undefined]],
  ]);
  expect(await runRow("notice")).toEqual({ effect: "change", reason: null, allowed: 0, verified_version: "v7" });
  expect(await runRow("export")).toEqual({ effect: "view", reason: null, allowed: 0, verified_version: "v7" });
  // The guide whose places only a press brings up holds too: a replay reached them.
  expect(await env.DB.prepare("SELECT status, verified_version, note FROM guides WHERE id = 'notice'").first()).toEqual({ status: "draft", verified_version: "v7", note: null });
  expect(await summary()).toEqual({ kept: 0, updated_places: 0, broken: 0, drafts: 2, unverified: 0, runs: 2, runs_none: 0, runs_lost: 0 });
});

it("presses nothing when writes cannot be stopped", async () => {
  await inUse(NOTICE, [OPEN, TITLE, SAVE], NOTICE_RUN);
  await queue();
  const { d, log } = deps({ manifest: AGREED, buttons: { "#attendance": [item("作る")], "#reports": [item("書き出す")] }, lock: () => false, places: onlyOpened, draft: drafted([EXPORT], [EXPORT_RUN]) });
  await runAll(E, d);
  expect([log.locks, log.pressed, log.replays]).toEqual([1, [], []]);
  expect((await run()).status).toBe("done");
  // Drafted as for an app that did not agree: a run nobody can check is not asked for.
  expect([log.given[0].allow_run, log.prompts[0].text.includes("押すと出る場所"), log.prompts[0].system.includes("代わりに操作する段")]).toEqual([false, false, false]);
  // The run and the guide the operator put in use stay as they are.
  expect(await runRow("notice")).toEqual({ effect: "change", reason: null, allowed: 1, verified_version: "v6" });
  expect(await env.DB.prepare("SELECT status, verified_version FROM guides WHERE id = 'notice'").first()).toEqual({ status: "approved", verified_version: "v6" });
  expect(await runRow("export")).toBeNull();
  expect(await summary()).toEqual({ kept: 0, updated_places: 0, broken: 0, drafts: 1, unverified: 0, runs_skipped: true });
});

it("a lock that fails later leaves the runs as they are too", async () => {
  await inUse(NOTICE, [OPEN, TITLE, SAVE], NOTICE_RUN);
  await queue();
  const { d, log } = deps({ manifest: AGREED, buttons: { "#attendance": [item("作る")] }, lock: (n) => n < 3, places: onlyOpened, draft: drafted([NOTICE, EXPORT], [EXPORT_RUN]) });
  await runAll(E, d);
  expect([log.locks, log.pressed.length, log.replays.length]).toEqual([3, 1, 1]);
  expect(await runRow("notice")).toMatchObject({ allowed: 1, verified_version: "v6" });
  expect(await runRow("export")).toBeNull();
  expect(await env.DB.prepare("SELECT status FROM guides WHERE id = 'notice'").first()).toEqual({ status: "approved" });
  expect(await summary()).toMatchObject({ runs_skipped: true });
});

it("does not press careful buttons, more than twelve a page, or the same menu twice", async () => {
  await queue();
  const menu = [item("通知", { near: "" }), item("ログアウト"), item("Sign out"), item("アカウント")];
  const many = Array.from({ length: 14 }, (_, i) => item(`${i + 1}番`));
  const { d, log } = deps({
    manifest: AGREED,
    buttons: {
      "#attendance": [...menu, item("承認", { near: "操作", count: 5 }), item("削除", { near: "操作", count: 5 }), item("ヘルプ", { role: "link" }), item("検索", { role: "textbox" })],
      "#shifts": [...menu, item("承認", { near: "対応", count: 2 }), item("承認", { near: "操作" })],
      "#reports": [...menu, ...many],
    },
  });
  await runAll(E, d);
  expect(log.pressed).toEqual(["#attendance 通知", "#attendance 承認", "#shifts 承認", ...many.slice(0, 12).map((x) => `#reports ${x.name}`)]);
});

it("keeps at most twenty pictures, and drops those of the last learning", async () => {
  for (const page of ["attendance~1", "shifts~9", "reports"]) await saveShot(env, "shiftnote", page, "v1", new Uint8Array([9]), 1, 1, 1);
  await saveShot(env, "other", "attendance~1", "v1", new Uint8Array([9]), 1, 1, 1);
  await queue();
  const { d, log } = deps({
    manifest: AGREED,
    buttons: Object.fromEntries(["#attendance", "#shifts", "#reports"].map((p) => [p, Array.from({ length: 8 }, (_, i) => item(`${p}${i}`))])),
    press: (_p, name) => [item(`${name}の小窓`)],
  });
  await runAll(E, d);
  const shots = (await env.DB.prepare("SELECT page, version FROM learn_shots WHERE app_id = 'shiftnote' AND instr(page, '~') > 0").all<{ page: string; version: string }>()).results;
  expect([shots.length, shots.filter((s) => s.version !== "v7")]).toEqual([20, []]);
  expect(log.prompts[0].images).toHaveLength(23);
  // Beyond the pictures, the places are still told.
  expect(log.prompts[0].text).toContain('### 画面 reports で［#reports7］（button）を押したあと\n[{"role":"button","name":"#reports7の小窓"');
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM learn_shots WHERE app_id = 'other'").first<any>()).n).toBe(1);
});

it("keeps at most forty places a press and 120 a page", async () => {
  await queue();
  const buttons = Object.fromEntries(["#attendance", "#shifts"].map((p) => [p, Array.from({ length: 5 }, (_, i) => item(`${p}${i}`))]));
  const { d, log } = deps({ manifest: AGREED, buttons, press: (_p, name) => Array.from({ length: name.endsWith("0") ? 50 : 35 }, (_, i) => item(`${name}の${i}番`)) });
  await runAll(E, d);
  const kept = (name: string) => log.prompts[0].text.split(`"${name}の`).length - 1;
  expect(["#attendance", "#shifts"].map((p) => [0, 1, 2, 3, 4].map((i) => kept(`${p}${i}`)))).toEqual([[40, 35, 35, 10, 0], [40, 35, 35, 10, 0]]);
});

it("checks the account again before pressing", async () => {
  await queue();
  const { d, log } = deps({ manifest: AGREED, buttons: { "#attendance": [item("作る")] }, passport: (open) => (open <= 3 ? passportFor("learn") : passportFor("demo", "u0")) });
  await runAll(E, d);
  expect(await run()).toMatchObject({ status: "failed", error: LEARN_TEXT.notLearner });
  expect([log.opens, log.locks, log.pressed, log.drafts]).toEqual([4, 0, [], 0]);

  await queue();
  const b = deps({ manifest: AGREED, draft: drafted([EXPORT], [EXPORT_RUN]), passport: (open) => (open <= 4 ? passportFor("learn") : passportFor("demo", "u0")) });
  await runAll(E, b.d);
  expect(await run()).toMatchObject({ status: "failed", error: LEARN_TEXT.notLearner });
  expect([b.log.checks, b.log.locks, b.log.replays]).toEqual([1, 0, []]);
});

it("a replay cut off is tried again and the earlier ones are not repeated", async () => {
  await queue();
  const { d, log } = deps({
    manifest: AGREED,
    draft: drafted([NOTICE, EXPORT], [NOTICE_RUN, EXPORT_RUN]),
    replay: (steps, n) => {
      if (n === 2) throw new Error("browser crashed");
      return went(steps, { reads: 1 });
    },
  });
  await runAll(E, d);
  expect(log.replays.map((r) => r.steps.length)).toEqual([3, 1, 1]);
  expect([(await run()).status, log.opens === log.closes]).toEqual(["done", true]);
  expect(await summary()).toMatchObject({ runs: 2 });
});

it("a replay that fails three times is given up, and everything else is learned", async () => {
  await queue();
  const crash = (steps: Replayed) => {
    if (steps.length > 1) throw new Error("browser crashed");
    return went(steps, { reads: 1 });
  };
  const { d, log } = deps({ manifest: AGREED, draft: drafted([NOTICE, EXPORT], [NOTICE_RUN, EXPORT_RUN]), replay: crash });
  await runAll(E, d);
  expect(log.replays.map((r) => r.steps.length)).toEqual([3, 3, 3, 1]);
  expect(await run()).toMatchObject({ status: "done", error: null });
  expect(await runRow("notice")).toMatchObject({ effect: "none", reason: "確かめの途中で止まりました" });
  expect(await summary()).toMatchObject({ drafts: 2, runs: 1, runs_none: 1 });
});

it("a pressing stage stopped three times without an answer is given up the same way", async () => {
  await queue();
  const { d, log } = deps({ manifest: AGREED, buttons: { "#attendance": [item("作る")], "#shifts": [item("連絡")] }, draft: drafted([EXPORT], [EXPORT_RUN]) });
  const stop = () => env.DB.prepare("UPDATE learn_runs SET attempts = 3 WHERE status = 'running'").run();
  for (let i = 0; i < 3; i++) await learnStep(E, d, "shiftnote");
  await stop(); // while it pressed on the first page
  expect(await learnStep(E, d, "shiftnote")).toBe("more");
  expect((await run()).attempts).toBe(0);
  for (let i = 0; i < 3; i++) await learnStep(E, d, "shiftnote"); // the second page, the draft, the check
  await stop(); // while it went through the run
  await runAll(E, d);
  expect([log.pressed, log.replays.length]).toEqual([["#shifts 連絡"], 0]);
  expect((await run()).status).toBe("done");
  expect(await runRow("export")).toMatchObject({ effect: "none", reason: "確かめの途中で止まりました" });
});

it("a page that cannot be pressed on three times is left out", async () => {
  await queue();
  const { d, log } = deps({
    manifest: AGREED,
    buttons: { "#attendance": [item("作る")], "#reports": [item("書き出す")] },
    press: (path) => {
      if (path === "#attendance") throw new Error("timeout");
      return [item("形式")];
    },
  });
  await runAll(E, d);
  expect(log.pressed).toEqual(["#attendance 作る", "#attendance 作る", "#attendance 作る", "#reports 書き出す"]);
  expect([(await run()).status, log.prompts[0].text.includes('"形式"')]).toEqual(["done", true]);
});

it("a browser that cannot start, or a check that fails, ends the learning as before: no page and no run is to blame", async () => {
  await queue();
  const first = deps({ manifest: AGREED, buttons: { "#attendance": [item("作る")] }, openFails: (pressing) => pressing });
  for (let i = 0; i < 3; i++) await learnStep(E, first.d, "shiftnote"); // the scans
  expect([await learnStep(E, first.d, "shiftnote"), await learnStep(E, first.d, "shiftnote"), await learnStep(E, first.d, "shiftnote")]).toEqual(["retry", "retry", "idle"]);
  expect(await run()).toMatchObject({ status: "failed", error: "ブラウザ機能を使えませんでした。" });

  await queue();
  const crash = () => {
    throw new Error("browser crashed");
  };
  const second = deps({ manifest: AGREED, places: crash, draft: drafted([EXPORT], [EXPORT_RUN]) });
  await runAll(E, second.d);
  expect(await run()).toMatchObject({ status: "failed", error: "学習の途中で止まりました。" });
  expect([second.log.opens, second.log.replays]).toEqual([6, []]); // three scans, then the check three times
});

it("the lists of places leave the row once the draft is made: a row has a limit", async () => {
  await queue();
  const { d } = deps({ manifest: AGREED, buttons: { "#attendance": [item("作る")] }, press: () => [item("題名")], draft: drafted([EXPORT], [EXPORT_RUN]) });
  const lists = async () => Object.keys(JSON.parse((await env.DB.prepare("SELECT state FROM learn_runs").first<string>("state"))!)).filter((k) => k === "scans" || k === "explored");
  for (let i = 0; i < 4; i++) await learnStep(E, d, "shiftnote"); // three scans, then the press
  expect(await lists()).toEqual(["scans", "explored"]);
  await learnStep(E, d, "shiftnote");
  expect(await lists()).toEqual([]);
});

it("an allowed run is replayed as it is; the new draft only when it no longer does the same", async () => {
  await inUse(NOTICE, [OPEN, TITLE, SAVE], NOTICE_RUN);
  const newer: RunDraft = { ...NOTICE_RUN, steps: [step(OPEN, "click"), step(SAVE, "click")], params: [], targets: [OPEN, SAVE] };
  await queue();
  const same = deps({ manifest: AGREED, draft: drafted([NOTICE], [newer]), replay: (steps) => went(steps, { writes: 1 }) });
  await runAll(E, same.d);
  expect(same.log.replays.map((r) => r.steps.length)).toEqual([3]);
  expect(await runRow("notice")).toEqual({ effect: "change", reason: null, allowed: 1, verified_version: "v7" });

  await queue();
  const other = deps({ manifest: { ...AGREED, version: "v8" }, draft: drafted([NOTICE], [newer]), replay: (steps, n) => (n === 1 ? { ...went(steps, {}), failed: { step: 1, reason: "場所が見つかりません" } } : went(steps, { writes: 1 })) });
  await runAll(E, other.d);
  expect(other.log.replays.map((r) => r.steps.length)).toEqual([3, 2]);
  expect(await runRow("notice")).toEqual({ effect: "change", reason: "新しい版で変わったため、もう一度許可してください。", allowed: 0, verified_version: "v8" });
  expect(await summary()).toMatchObject({ kept: 1, runs: 1, runs_lost: 1 });
});

it("types trial values that mean nothing: today and this month in Japan, 「テスト」, the second choice", async () => {
  const f = (role: Role, name: string, kind: Target["kind"] = "one") => spot("reports", role, name, kind);
  const parts: [Target, RunStep["do"], GuideParam | null][] = [
    [f("date", "日"), "fill", cond("day", "date")],
    [f("date", "月"), "fill", cond("month", "month")],
    [f("textbox", "名前"), "fill", cond("name", "text")],
    [f("combobox", "形式"), "select", cond("format", "choice", { choices: ["CSV", "PDF", "Excel"] })],
    [f("combobox", "1つだけ"), "select", cond("only", "choice", { choices: ["CSV"] })],
    [f("combobox", "部署"), "select", cond("dept", "choice")],
    [f("checkbox", "見出し"), "check", cond("head", "bool")],
    [f("textbox", "電話番号"), "user", null],
    [f("date", "ご自分の日"), "user", null],
    [f("checkbox", "同意"), "user", null],
    [f("combobox", "ご自分の部署"), "user", null],
    [f("button", "選ぶ", "scope"), "user", null],
    [CSV, "click", null],
  ];
  const all: RunDraft = { guide_id: "export", steps: parts.map(([t, act, p]) => step(t, act, p?.name)), params: parts.flatMap(([, , p]) => (p ? [p] : [])), targets: parts.map(([t]) => t) };
  await queue();
  const { d, log } = deps({ manifest: AGREED, draft: drafted([EXPORT], [all]), now: Date.UTC(2026, 11, 31, 15, 30) }); // 00:30 on January 1st in Japan
  await runAll(E, d);
  expect(log.replays[0].steps.map((s) => s.value)).toEqual(["2027-01-01", "2027-01", "テスト", "PDF", "CSV", undefined, true, "テスト", "2027-01-01", true, undefined, undefined, undefined]);
});

it("a replay also looks for the places the checks did not see", async () => {
  // The guide's own place has another id than the run's, and another way to find it.
  const marked: Target = { ...SAVE, id: "attendance.save2", locator: { mark: "save" } };
  await queue();
  const { d, log } = deps({
    manifest: AGREED,
    places: (name) => (name === "" ? 0 : onlyOpened(name)),
    draft: async () => ({ draft: { targets: [OPEN, TITLE, SAVE, marked], guides: [guideOf("notice", "お知らせを作る", [OPEN, marked])], runs: [NOTICE_RUN], bad_runs: [] }, usage: [], model: "claude-opus-5-5" }),
    replay: (steps) => ({ ...went(steps, { writes: 1 }), found: [marked] }),
  });
  await runAll(E, d);
  expect(log.replays[0].look).toEqual([{ path: "#attendance", target: marked }]);
  expect(await env.DB.prepare("SELECT verified_version FROM guides WHERE id = 'notice'").first()).toEqual({ verified_version: "v7" });
});

it("a run on a screen without an address is not gone through: the browser would look at whatever is open", async () => {
  const away = spot("dashboard", "button", "見る");
  const lost: RunDraft = { guide_id: "export", steps: [step(CSV, "click"), step(away, "click")], params: [], targets: [CSV, away] };
  await queue();
  const { d, log } = deps({ manifest: { ...AGREED, pages: [...AGREED.pages, M.pages[0]] }, draft: drafted([EXPORT], [lost]) });
  expect(M.pages[0]).toMatchObject({ id: "dashboard" });
  await runAll(E, d);
  expect(log.replays).toEqual([]);
  expect(await runRow("export")).toMatchObject({ effect: "none", reason: "2 番目の段: 画面のアドレスがないため確かめられません" });
});

it("the words of a guide's title, old or new, keep Mimo's hands off", async () => {
  await inUse({ ...NOTICE, title: "請求の締め" }, [OPEN, TITLE, SAVE]);
  await queue();
  const { d } = deps({ manifest: AGREED, draft: drafted([NOTICE, EXPORT], [NOTICE_RUN, EXPORT_RUN]), replay: (steps) => went(steps, { writes: 1 }) });
  await runAll(E, d);
  expect(await runRow("notice")).toMatchObject({ effect: "none", reason: "大切な操作です" });
  expect(await runRow("export")).toMatchObject({ effect: "change" });

  await queue();
  const b = deps({ manifest: AGREED, draft: drafted([{ ...EXPORT, title: "退職の届け" }], [EXPORT_RUN]), replay: (steps) => went(steps, { writes: 1 }) });
  await runAll(E, b.d);
  expect(await runRow("export")).toMatchObject({ effect: "none", reason: "大切な操作です" });
});
