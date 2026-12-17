import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import type { AppRecord } from "../src/apps";
import { signPassport } from "../src/auth";
import type { Env, Manifest } from "../src/contract";
import type { Draft, Drafted } from "../src/learn-draft";
import { defaultLearnModel, learnStep, type LearnDeps, type LearnPort } from "../src/learn-run";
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
function deps(over: { passport?: (open: number) => Promise<string>; scanFails?: (path: string, n: number) => boolean; draft?: () => Promise<Drafted> } = {}) {
  const log: Log = { opens: 0, closes: 0, scans: [], checks: 0, drafts: 0, manifests: 0 };
  let scanCalls = 0;
  const port = (): LearnPort => ({
    async open() {
      log.opens++;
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
      return targets.map(() => ({ n: 1, box: { x: 1, y: 2, w: 3, h: 4 } }));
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
      manifest: async () => (log.manifests++, MAN),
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
