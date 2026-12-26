// One learning run, one stage per call (a Durable Object alarm calls this again while there is more).
// Stages: scan each page → draft with the AI → check every guide on the screens → save.
// Every stage that opens the browser first checks that it is logged in as the learning account.
import { loadAiSettings } from "./ai-settings";
import type { AppClient, AppRecord } from "./apps";
import { getApp } from "./apps";
import { appSecret, verifyPassport } from "./auth";
import { costYen } from "./budget";
import type { Env, HelpArticle, Manifest } from "./contract";
import { rowToGuide, rowToTarget, type Guide, type GuideRow, type Target, type TargetRow } from "./guides";
import { LearnError, learnPrompt, LearnRetry, type Draft, type Drafted, type LearnPrompt, type ScanPageResult, type Spent } from "./learn-draft";
import { alignDraftIds, applyLearning, checkKey, planChecks, type Box, type CheckItem, type CheckResult } from "./learn-merge";
import { getLearnAccount, getShot, learnCredentials, learnSecretName, monthLearnCost, queueRun, saveShot, type LearnAccount, type LearnRun } from "./learn-store";
import { modelInfo, type Provider } from "./models";

export interface LearnPort {
  /** Opens the browser and logs in. */
  open(): Promise<void>;
  /** The passport the logged-in page gets from the app. */
  passport(): Promise<string>;
  scan(path: string): Promise<{ scan: ScanPageResult; jpeg: Uint8Array; width: number; height: number }>;
  /** For each target: how many places were found, and the first one's box on the page. */
  check(path: string | undefined, targets: Target[]): Promise<{ n: number; box: Box | null }[]>;
  close(): Promise<void>;
}
export type LearnDeps = {
  port: (app: AppRecord, account: LearnAccount, creds: { id: string; password: string }) => LearnPort;
  draft: (prompt: LearnPrompt, m: Manifest, model: string) => Promise<Drafted>;
  app: (app: AppRecord, passport: string) => Pick<AppClient, "manifest" | "helpSearch">;
  now: () => number;
};
export type LearnState = {
  stage: "scan" | "draft" | "check" | "save";
  manifest?: Manifest;
  help?: HelpArticle[];
  page?: number;
  scans?: Record<string, ScanPageResult>;
  draft?: Draft | null;
  checks?: CheckItem[];
  check?: number;
  results?: Record<string, CheckResult>;
};

export const LEARN_TEXT = {
  notLearner: "学習用アカウントではありません。学習を止めました。",
  overCap: "今月の学習の上限に達しました。",
  noAccount: "学習用アカウントが登録されていません。",
  loginFailed: "ログインできませんでした。",
  noBrowser: "ブラウザ機能を使えませんでした。",
  noKey: "AI のキーが設定されていません。",
  busy: "学習はすでに動いています。",
  stopped: "学習の途中で止まりました。",
  noApp: "アプリが登録されていません。",
  noPages: "開ける画面（path のある画面）がマニフェストにありません。",
} as const;
const MAX_ATTEMPTS = 3;
const CHECKS_PER_STAGE = 5;
const HELP_MAX = 10;

export function defaultLearnModel(provider: Provider): string {
  return provider === "openai" ? "gpt-6.2-sol" : "claude-opus-5-5";
}

type RunRow = LearnRun & { state: string | null };

/** Advances the app's oldest open run by one stage. "more": call again soon; "retry": call again after a while. */
export async function learnStep(env: Env, deps: LearnDeps, appId: string): Promise<"more" | "retry" | "idle"> {
  const run = await env.DB.prepare("SELECT * FROM learn_runs WHERE app_id = ? AND status IN ('queued','running') ORDER BY id LIMIT 1").bind(appId).first<RunRow>();
  if (!run) return "idle";
  const now = deps.now();
  // A stage counts as tried before it runs, so one that is cut off without reaching the catch below
  // (the Worker stopped, the alarm ran out of time) still counts toward the limit.
  if (run.attempts >= MAX_ATTEMPTS) return fail(env, run.id, appId, LEARN_TEXT.stopped, now, 0, undefined);
  await env.DB.prepare("UPDATE learn_runs SET status = 'running', started_at = COALESCE(started_at, ?), attempts = attempts + 1 WHERE id = ?").bind(now, run.id).run();
  let state: LearnState = { stage: "scan", page: 0, scans: {} };
  let port: LearnPort | null = null;
  try {
    if (run.state) state = JSON.parse(run.state) as LearnState;
    const account = await getLearnAccount(env, appId);
    if (!account) throw new LearnError("app_error", LEARN_TEXT.noAccount);
    const app = await getApp(env, appId);
    if (!app) throw new LearnError("app_error", LEARN_TEXT.noApp);
    const creds = learnCredentials(env, appId);
    if (!creds) throw new LearnError("app_error", `ログイン情報（${learnSecretName(appId)}）が設定されていません。`);
    const openChecked = async () => {
      port = deps.port(app, account, creds);
      await port.open();
      const token = await port.passport();
      await checkAccount(env, app, account, token);
      return { port, token };
    };

    let cost = 0;
    if (state.stage === "scan") {
      const { port: p, token } = await openChecked();
      if (!state.manifest) {
        const client = deps.app(app, token);
        state.manifest = await client.manifest();
        if (!state.manifest.pages.some((x) => x.path)) throw new LearnError("app_error", LEARN_TEXT.noPages);
        state.help = await collectHelp(client, state.manifest);
        // A version run keeps the version it was queued for (that is what keeps it from being queued twice).
        await env.DB.prepare("UPDATE learn_runs SET version = ? WHERE id = ? AND version IS NULL").bind(state.manifest.version, run.id).run();
      }
      const pages = state.manifest.pages.filter((x) => x.path);
      const page = pages[state.page ?? 0];
      if (page) {
        const shot = await p.scan(page.path!);
        await saveShot(env, appId, page.id, state.manifest.version, shot.jpeg, shot.width, shot.height, now);
        state.scans = { ...state.scans, [page.id]: shot.scan };
        state.page = (state.page ?? 0) + 1;
      }
      if ((state.page ?? 0) >= pages.length) state.stage = "draft";
    } else if (state.stage === "draft") {
      const m = state.manifest!;
      if (run.trigger === "version" && (await monthLearnCost(env, appId, now)) >= account.cap_yen) throw new LearnError("over_cap", LEARN_TEXT.overCap);
      const ai = await loadAiSettings(env);
      const model = account.model ?? defaultLearnModel(ai.provider);
      if (!env.LEARN_FAKE_DRAFT) {
        const provider = modelInfo(model)?.provider ?? ai.provider;
        if (!(provider === "openai" ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY)) throw new LearnError("no_key", LEARN_TEXT.noKey);
      }
      const scans: { page: string; scan: ScanPageResult; jpeg: string }[] = [];
      for (const [page, scan] of Object.entries(state.scans ?? {})) {
        const shot = await getShot(env, appId, page);
        if (shot) scans.push({ page, scan, jpeg: base64(new Uint8Array(shot.image)) });
      }
      const existing = await existingGuides(env, appId);
      const known = {
        guides: existing.guides.map((g) => ({ id: g.id, title: g.title, status: g.status })),
        targets: [...existing.targets.values()].map((t) => ({ id: t.id, page: t.page, label: t.label })),
      };
      const drafted = await deps.draft(learnPrompt(m, state.help ?? [], scans, known), m, model);
      const fx = Number(env.FX_JPY_PER_USD) || 150;
      cost = drafted.usage.reduce((sum, u) => sum + costYen(drafted.model, u, fx), 0);
      state.draft = alignDraftIds(drafted.draft, existing.guides);
      state.checks = planChecks(existing, state.draft, m);
      state.check = 0;
      state.results = {};
      state.stage = "check";
    } else if (state.stage === "check") {
      const checks = state.checks ?? [];
      if ((state.check ?? 0) < checks.length) {
        const { port: p } = await openChecked();
        const results = { ...state.results };
        let i = state.check ?? 0;
        const pressing = state.manifest!.allow_run === true;
        for (const end = Math.min(checks.length, i + CHECKS_PER_STAGE); i < end; i++) results[checkKey(checks[i].guide_id, checks[i].source)] = await checkOne(p, checks[i], pressing);
        state.results = results;
        state.check = i;
      }
      if ((state.check ?? 0) >= checks.length) state.stage = "save";
    } else {
      const version = state.manifest!.version;
      const summary = await applyLearning(env, appId, version, state.draft ?? null, new Map(Object.entries(state.results ?? {})), now);
      await env.DB.prepare("UPDATE learn_runs SET status = 'done', state = NULL, summary = ?, finished_at = ?, attempts = 0 WHERE id = ?")
        .bind(JSON.stringify(summary), now, run.id)
        .run();
      return next(env, appId, version, now);
    }
    await env.DB.prepare("UPDATE learn_runs SET state = ?, attempts = 0, cost_yen = cost_yen + ? WHERE id = ?").bind(JSON.stringify(state), cost, run.id).run();
    return "more";
  } catch (e) {
    const spent = spentYen(env, e);
    const learned = state.manifest?.version;
    if (e instanceof LearnError) return fail(env, run.id, appId, e.message, now, spent, learned);
    console.error(`[mimo] learning ${appId} stage ${state.stage}:`, (e as Error).message);
    if (run.attempts + 1 >= MAX_ATTEMPTS) return fail(env, run.id, appId, e instanceof LearnRetry ? e.finalMessage : LEARN_TEXT.stopped, now, spent, learned);
    if (spent) await env.DB.prepare("UPDATE learn_runs SET cost_yen = cost_yen + ? WHERE id = ?").bind(spent, run.id).run();
    return e instanceof LearnRetry ? "retry" : "more";
  } finally {
    if (port) await (port as LearnPort).close().catch(() => {});
  }
}

async function fail(env: Env, id: number, appId: string, message: string, now: number, spent: number, learned: string | undefined): Promise<"more" | "idle"> {
  await env.DB.prepare("UPDATE learn_runs SET status = 'failed', state = NULL, error = ?, finished_at = ?, cost_yen = cost_yen + ? WHERE id = ?")
    .bind(message, now, spent, id)
    .run();
  return next(env, appId, learned, now);
}
/** After a run ends: if the app's version moved on while it ran, learn that version too (once: queueRun skips a version already queued). */
async function next(env: Env, appId: string, learned: string | undefined, now: number): Promise<"more" | "idle"> {
  const app = await env.DB.prepare("SELECT manifest_version FROM apps WHERE app_id = ?").bind(appId).first<{ manifest_version: string | null }>();
  const current = app?.manifest_version;
  if (current && current !== learned) await queueRun(env, appId, "version", current, now);
  const q = await env.DB.prepare("SELECT 1 FROM learn_runs WHERE app_id = ? AND status IN ('queued','running')").bind(appId).first();
  return q ? "more" : "idle";
}

/** What the AI calls of a failed draft had cost (draftWithAi puts it on the error). */
function spentYen(env: Env, e: unknown): number {
  const s = (e as { spent?: Spent } | null)?.spent;
  if (!s || !Array.isArray(s.usage)) return 0;
  const fx = Number(env.FX_JPY_PER_USD) || 150;
  return s.usage.reduce((sum, u) => sum + costYen(s.model, u, fx), 0);
}

/** The passport must be the app's own, for the registered learning account. */
async function checkAccount(env: Env, app: AppRecord, account: LearnAccount, token: string): Promise<void> {
  const p = await verifyPassport(token, (id) => (id === app.app_id ? appSecret(env, app.secret_name) : undefined)).catch(() => null);
  if (!p || p.app_id !== app.app_id || p.tenant_id !== account.tenant_id || p.user_id !== account.user_id) {
    throw new LearnError("not_learner", LEARN_TEXT.notLearner);
  }
}

async function collectHelp(client: Pick<AppClient, "helpSearch">, m: Manifest): Promise<HelpArticle[]> {
  const out = new Map<string, HelpArticle>();
  for (const p of m.pages) {
    if (out.size >= HELP_MAX) break;
    const found = await client.helpSearch(p.name).catch(() => [] as HelpArticle[]);
    for (const a of Array.isArray(found) ? found : []) if (out.size < HELP_MAX && typeof a?.title === "string" && typeof a.body === "string") out.set(a.title, a);
  }
  return [...out.values()];
}

async function existingGuides(env: Env, appId: string): Promise<{ guides: Guide[]; targets: Map<string, Target> }> {
  const [g, t] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM guides WHERE app_id = ?").bind(appId),
    env.DB.prepare("SELECT * FROM guide_targets WHERE app_id = ?").bind(appId),
  ]);
  const guides: Guide[] = [];
  for (const r of g.results as GuideRow[]) {
    try {
      guides.push(rowToGuide(r));
    } catch {}
  }
  const targets = new Map<string, Target>();
  for (const r of t.results as TargetRow[]) {
    try {
      targets.set(r.id, rowToTarget(r));
    } catch {}
  }
  return { guides, targets };
}

/** pressing: the replays that follow may still reach a place that is not there when its page opens. */
async function checkOne(port: LearnPort, item: CheckItem, pressing: boolean): Promise<CheckResult> {
  const boxes: Record<string, Box> = {};
  const missing: Target[] = [];
  let reason = "";
  for (const [i, s] of item.steps.entries()) {
    const no = (why: string): CheckResult => ({ ok: false, reason: reason || `${i + 1} 番目の段: ${why}` });
    // Without an address the browser would look at whatever screen is open: never call that a pass.
    if (!s.path) return no("画面のアドレスがないため確かめられません");
    const [found] = await port.check(s.path, [s.target]);
    const n = found?.n ?? 0;
    if (n === 0) {
      const gone = no("場所が見つかりません") as { ok: false; reason: string };
      // Before the first step on its page nothing was pressed there that could bring it up.
      if (!pressing || item.steps.findIndex((x) => x.page === s.page) === i) return gone;
      reason = gone.reason;
      missing.push(s.target);
      continue;
    }
    if (s.target.kind === "one" && n > 1) return no("場所が1つに絞れません");
    if (found.box) boxes[s.target.id] = found.box;
  }
  return reason ? { ok: false, reason, missing, boxes } : { ok: true, boxes };
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
