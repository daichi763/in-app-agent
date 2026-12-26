// One learning run, one stage per call (a Durable Object alarm calls this again while there is more).
// Stages: scan each page → draft with the AI → check every guide on the screens → save.
// For an app that lets Mimo operate its screens (allow_run), writes are stopped and buttons pressed as well:
// explore (what does a press bring up?) before the draft, and going through each run after the checks.
// Every stage that opens the browser first checks that it is logged in as the learning account.
import { loadAiSettings } from "./ai-settings";
import type { AppClient, AppRecord } from "./apps";
import { getApp } from "./apps";
import { appSecret, verifyPassport } from "./auth";
import { costYen } from "./budget";
import type { Env, HelpArticle, Manifest } from "./contract";
import { rowToGuide, rowToTarget, type Guide, type GuideRow, type Target, type TargetRow } from "./guides";
import { LearnError, learnPrompt, LearnRetry, type Draft, type Drafted, type LearnPrompt, type ScanItem, type ScanPageResult, type Spent } from "./learn-draft";
import { alignDraftIds, applyLearning, checkKey, planChecks, type Box, type CheckItem, type CheckResult } from "./learn-merge";
import { PRESS_LIMITS, replaySteps, toPress, type ReplayStep } from "./learn-press";
import { dropPressShots, getLearnAccount, getShot, learnCredentials, learnSecretName, monthLearnCost, queueRun, saveShot, type LearnAccount, type LearnRun } from "./learn-store";
import { modelInfo, type Provider } from "./models";
import type { Explored, Opened } from "./run-draft";
import { classify, type ReplayTrace, type RunOutcome } from "./run-effect";
import { applyRuns, foundInReplay, planReplays, storedRuns, wantsNext, type Replays, type RunResult } from "./run-merge";

export type Looked = { path: string; target: Target }[];
export interface LearnPort {
  /** Opens the browser and logs in. pressing: writes will be stopped (lock) and buttons pressed. */
  open(pressing?: boolean): Promise<void>;
  /** The passport the logged-in page gets from the app. */
  passport(): Promise<string>;
  scan(path: string): Promise<{ scan: ScanPageResult; jpeg: Uint8Array; width: number; height: number }>;
  /** For each target: how many places were found, and the first one's box on the page. */
  check(path: string | undefined, targets: Target[]): Promise<{ n: number; box: Box | null }[]>;
  /** Stops every write from here on, and tries whether that holds. After false, nothing may be pressed. */
  lock(): Promise<boolean>;
  /** Opens the page again and presses one button. items: the places that came up; null: it could not be pressed. */
  press(path: string, item: ScanItem): Promise<{ items: ScanItem[]; moved: boolean; jpeg: Uint8Array | null; width: number; height: number } | null>;
  /** Goes through a run. look: places to look for on the way, wherever a step's page opens. */
  replay(steps: ReplayStep[], look: Looked): Promise<ReplayTrace>;
  close(): Promise<void>;
}
export type LearnDeps = {
  port: (app: AppRecord, account: LearnAccount, creds: { id: string; password: string }) => LearnPort;
  draft: (prompt: LearnPrompt, m: Manifest, model: string) => Promise<Drafted>;
  app: (app: AppRecord, passport: string) => Pick<AppClient, "manifest" | "helpSearch">;
  now: () => number;
};
export type LearnState = {
  stage: "scan" | "explore" | "draft" | "check" | "save";
  manifest?: Manifest;
  help?: HelpArticle[];
  page?: number;
  scans?: Record<string, ScanPageResult>;
  /** How many of the pages with something to press are done. */
  explore?: number;
  /** What the presses brought up. shot is the picture's name here (learn_shots), not the picture. */
  explored?: Explored;
  /** false: writes could not be stopped, so nothing is pressed any more. */
  locked?: boolean;
  draft?: Draft | null;
  checks?: CheckItem[];
  check?: number;
  results?: Record<string, CheckResult>;
  replays?: Replays[];
  run_results?: RunResult[];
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
  noPath: "画面のアドレスがないため確かめられません",
  cutOff: "確かめの途中で止まりました",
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
  if (run.attempts >= MAX_ATTEMPTS) return (await leaveOut(env, run)) ?? fail(env, run, LEARN_TEXT.stopped, now, 0, undefined);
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
    const openChecked = async (pressing = false) => {
      port = deps.port(app, account, creds);
      await port.open(pressing);
      const token = await port.passport();
      await checkAccount(env, app, account, token);
      return { port, token };
    };
    /** The browser to press in, or null when its writes cannot be stopped. */
    const openLocked = async () => {
      const { port: p } = await openChecked(true);
      state.locked = await p.lock();
      return state.locked ? p : null;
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
    } else if (state.stage === "explore") {
      const { page, buttons } = pagesToPress(state)[state.explore ?? 0];
      if (!state.explore) await dropPressShots(env, appId);
      const p = await openLocked();
      if (p) {
        const opened: Opened[] = [];
        let shots = Object.values(state.explored ?? {}).flat().filter((o) => o.shot).length;
        let room: number = PRESS_LIMITS.places;
        for (const button of buttons) {
          const got = await p.press(page.path, button);
          const items = got?.items.slice(0, Math.min(PRESS_LIMITS.items, room)) ?? [];
          if (!got || !items.length) continue;
          room -= items.length;
          let shot: string | null = null;
          if (got.jpeg && shots < PRESS_LIMITS.shots) {
            shots++;
            shot = `${page.id}~${opened.length + 1}`;
            await saveShot(env, appId, shot, state.manifest!.version, got.jpeg, got.width, got.height, now);
          }
          opened.push({ press: { role: button.role, name: button.name, near: button.near }, items, shot });
        }
        if (opened.length) state.explored = { ...state.explored, [page.id]: opened };
        state.explore = (state.explore ?? 0) + 1;
      }
    } else if (state.stage === "draft") {
      // A run that nobody could check is not asked for.
      const m = state.locked === false ? { ...state.manifest!, allow_run: false } : state.manifest!;
      if (run.trigger === "version" && (await monthLearnCost(env, appId, now)) >= account.cap_yen) throw new LearnError("over_cap", LEARN_TEXT.overCap);
      const ai = await loadAiSettings(env);
      const model = account.model ?? defaultLearnModel(ai.provider);
      if (!env.LEARN_FAKE_DRAFT) {
        const provider = modelInfo(model)?.provider ?? ai.provider;
        if (!(provider === "openai" ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY)) throw new LearnError("no_key", LEARN_TEXT.noKey);
      }
      const picture = async (name: string) => {
        const shot = await getShot(env, appId, name);
        return shot && base64(new Uint8Array(shot.image));
      };
      const scans: { page: string; scan: ScanPageResult; jpeg: string }[] = [];
      for (const [page, scan] of Object.entries(state.scans ?? {})) {
        const jpeg = await picture(page);
        if (jpeg) scans.push({ page, scan, jpeg });
      }
      const explored: Explored = {};
      for (const [page, opened] of Object.entries(state.explored ?? {})) {
        explored[page] = [];
        for (const o of opened) explored[page].push({ ...o, shot: o.shot && (await picture(o.shot)) });
      }
      const existing = await existingGuides(env, appId);
      const known = {
        guides: existing.guides.map((g) => ({ id: g.id, title: g.title, status: g.status })),
        targets: [...existing.targets.values()].map((t) => ({ id: t.id, page: t.page, label: t.label })),
      };
      const drafted = await deps.draft(learnPrompt(m, state.help ?? [], scans, known, explored), m, model);
      const fx = Number(env.FX_JPY_PER_USD) || 150;
      cost = drafted.usage.reduce((sum, u) => sum + costYen(drafted.model, u, fx), 0);
      state.draft = alignDraftIds(drafted.draft, existing.guides);
      state.checks = planChecks(existing, state.draft, m);
      state.check = 0;
      state.results = {};
      if (m.allow_run === true) state.replays = planReplays(await storedRuns(env, appId), state.draft, existing.guides);
      state.scans = state.explored = undefined; // only the draft needed them, and a row has a limit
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
      } else {
        const todo = nextReplay(state);
        if (todo) {
          const { guide_id } = todo.run;
          const steps = replaySteps(todo.run, state.manifest!, now);
          let trace: ReplayTrace | null = null;
          if ("lost" in steps) trace = { steps: [], failed: { step: steps.lost, reason: LEARN_TEXT.noPath }, found: [], long: [] };
          else trace = (await (await openLocked())?.replay(steps, unseen(state))) ?? null;
          if (trace) {
            const known = await env.DB.prepare("SELECT title FROM guides WHERE app_id = ? AND id = ?").bind(appId, guide_id).first<{ title: string }>();
            const drafted = state.draft?.guides.find((g) => g.id === guide_id);
            addResult(state, todo, classify(todo.run, `${known?.title ?? ""} ${drafted?.title ?? ""}`, trace, state.manifest!), trace.found);
          }
        }
      }
    } else {
      const m = state.manifest!;
      const version = m.version;
      const runs = state.locked === false ? null : (state.run_results ?? []);
      const results = foundInReplay(new Map(Object.entries(state.results ?? {})), runs);
      const summary = await applyLearning(env, appId, version, state.draft ?? null, results, now, m.actions);
      if (m.allow_run === true) Object.assign(summary, runs ? await applyRuns(env, appId, version, runs, state.draft?.bad_runs ?? [], now) : { runs_skipped: true });
      await env.DB.prepare("UPDATE learn_runs SET status = 'done', state = NULL, summary = ?, finished_at = ?, attempts = 0 WHERE id = ?")
        .bind(JSON.stringify(summary), now, run.id)
        .run();
      return next(env, run, version, now);
    }
    return await keep(env, run.id, state, cost);
  } catch (e) {
    const spent = spentYen(env, e);
    const learned = state.manifest?.version;
    if (e instanceof LearnError) return fail(env, run, e.message, now, spent, learned);
    console.error(`[mimo] learning ${appId} stage ${state.stage}:`, (e as Error).message);
    if (run.attempts + 1 >= MAX_ATTEMPTS) {
      const rest = e instanceof LearnRetry ? null : await leaveOut(env, run);
      return rest ?? fail(env, run, e instanceof LearnRetry ? e.finalMessage : LEARN_TEXT.stopped, now, spent, learned);
    }
    if (spent) await env.DB.prepare("UPDATE learn_runs SET cost_yen = cost_yen + ? WHERE id = ?").bind(spent, run.id).run();
    return e instanceof LearnRetry ? "retry" : "more";
  } finally {
    if (port) await (port as LearnPort).close().catch(() => {});
  }
}

const pagesToPress = (s: LearnState) => (s.manifest?.allow_run === true ? toPress(s.manifest, s.scans ?? {}) : []);
const checksLeft = (s: LearnState) => (s.check ?? 0) < (s.checks ?? []).length;

type NextReplay = Replays["tries"][number];
/** The run to go through next, once every check is done. */
function nextReplay(s: LearnState): NextReplay | null {
  if (checksLeft(s) || s.locked === false) return null;
  const done = s.run_results ?? [];
  const entry = s.replays?.find((r) => wantsNext(r, done));
  return entry ? entry.tries[done.filter((r) => r.guide_id === entry.guide_id).length] : null;
}
function addResult(s: LearnState, { source, run }: NextReplay, outcome: RunOutcome, found: Target[]): void {
  s.run_results = [...(s.run_results ?? []), { guide_id: run.guide_id, source, run, outcome, found }];
}
/** The places the checks did not find: a press on the way may bring them up. */
function unseen(s: LearnState): Looked {
  const missing = Object.values(s.results ?? {}).flatMap((r) => (r.ok ? [] : (r.missing ?? [])));
  return missing.flatMap((target) => {
    const path = s.manifest?.pages.find((p) => p.id === target.page)?.path;
    return path ? [{ path, target }] : [];
  });
}

/** Saves where the run stands, on the next stage when this one has nothing left. */
async function keep(env: Env, id: number, s: LearnState, cost = 0): Promise<"more"> {
  if (s.stage === "scan" && (s.page ?? 0) >= s.manifest!.pages.filter((p) => p.path).length) s.stage = pagesToPress(s).length ? "explore" : "draft";
  else if (s.stage === "explore" && (s.locked === false || (s.explore ?? 0) >= pagesToPress(s).length)) s.stage = "draft";
  else if (s.stage === "check" && !checksLeft(s) && !nextReplay(s)) s.stage = "save";
  await env.DB.prepare("UPDATE learn_runs SET state = ?, attempts = 0, cost_yen = cost_yen + ? WHERE id = ?").bind(JSON.stringify(s), cost, id).run();
  return "more";
}
/** A page or a run where pressing stopped learning again and again is left out, so the rest is still learned. null: the stage is not such a one. */
async function leaveOut(env: Env, run: RunRow): Promise<"more" | null> {
  let s: LearnState; // as it was before the stage began
  try {
    s = JSON.parse(run.state ?? "{}") as LearnState;
  } catch {
    return null;
  }
  const next = s.stage === "check" ? nextReplay(s) : null;
  if (next) addResult(s, next, { effect: "none", reason: LEARN_TEXT.cutOff, steps: next.run.steps, params: next.run.params, download: false, warned: false }, []);
  else if (s.stage === "explore") s.explore = (s.explore ?? 0) + 1;
  else return null;
  return keep(env, run.id, s);
}

async function fail(env: Env, run: RunRow, message: string, now: number, spent: number, learned: string | undefined): Promise<"more" | "idle"> {
  await env.DB.prepare("UPDATE learn_runs SET status = 'failed', state = NULL, error = ?, finished_at = ?, cost_yen = cost_yen + ? WHERE id = ?")
    .bind(message, now, spent, run.id)
    .run();
  return next(env, run, learned, now);
}
/**
 * After a run ends: if the app's version moved on since the run was asked for, learn that version too (once: queueRun skips
 * a version already queued). One that users met only before that is an older version: the run itself read the newest.
 */
async function next(env: Env, { app_id: appId, created_at }: RunRow, learned: string | undefined, now: number): Promise<"more" | "idle"> {
  const app = await env.DB.prepare("SELECT manifest_version FROM apps WHERE app_id = ? AND manifest_seen_at >= ?").bind(appId, created_at).first<{ manifest_version: string | null }>();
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
    if (!s.path) return no(LEARN_TEXT.noPath);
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
