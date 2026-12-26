// Doing it for the user: a guide that Mimo may operate itself ("run"), once the app and an operator agreed.
// The AI only names the guide and the values. What the card says and what the widget does come from the learned steps.
import type { Env, Manifest } from "./contract";
import type { ClientGuide, GuideSet, Target } from "./guides";
import type { ProposalStore } from "./proposals";
import { redact } from "./redact";

/** What learning saw happen. "unknown" is treated as "change"; "none" is never operated. */
export type RunEffect = "none" | "view" | "change" | "unknown";
/** do "open" only goes to the page (target ""); "user" waits for the user. */
export type RunStep = {
  page: string;
  target: string;
  say: string;
  do: "open" | "click" | "fill" | "select" | "check" | "user";
  param?: string;
  /** How often the screen read data after this step: the widget waits for as many before it goes on. */
  loads?: number;
};
export type GuideParam = {
  name: string;
  label: string;
  kind: "text" | "date" | "month" | "choice" | "bool";
  required: boolean;
  ask: string;
  /** Only when every company has the same choices. */
  choices?: string[];
  /** A field of several lines. */
  long?: true;
};
export const KIND_WORDS: Record<GuideParam["kind"], string> = { text: "文字", date: "日付", month: "月", choice: "選択", bool: "はい・いいえ" };
export type RunDef = { guide_id: string; steps: RunStep[]; params: GuideParam[]; targets: Target[]; effect: RunEffect; download: boolean; verified_version: string };
export type RunValues = Record<string, string | boolean>;
export type RunPlan = {
  /** The card's id (/v1/choose). */
  id: string;
  /** The run's id once started (/v1/run/*). */
  run_id: string;
  guide_id: string;
  title: string;
  version: string;
  effect: RunEffect;
  values: RunValues;
  /** Conditions the user fills in on the screen. */
  user_fills: string[];
  createdAt: number;
  startedAt?: number;
  /** committed: the last press was allowed once and is not again. */
  status: "open" | "running" | "committed";
  /** What the user agreed to, kept as it was shown. */
  card?: ClientPlan;
};
export type ClientPlan = { id: string; title: string; lines: string[]; notes: string[]; effect: string };
export type ClientRunStep = ClientGuide["steps"][number] & {
  do: RunStep["do"];
  value?: string | boolean;
  /** The condition and its value in words, for the last look before the press. */
  shown?: { label: string; value: string };
  /** The last press: the widget asks the user and the service first. */
  commit?: true;
  loads?: number;
};
export type ClientRun = { run_id: string; id: string; title: string; download: boolean; steps: ClientRunStep[] };

/** How long a card may be answered, and how long a started run may ask for its last press. */
export const RUN_TTL = { card: 600_000, running: 1_800_000 } as const;
export const TEXT_MAX = { line: 200, long: 2000 } as const;
/** From then on the plan is worth nothing, and its values go. */
export const planEnds = (p: RunPlan): number => (p.status === "open" ? p.createdAt + RUN_TTL.card : (p.startedAt ?? p.createdAt) + RUN_TTL.running);

// ---------- reading ----------

export type RunRow = { guide_id: string; steps: string; params: string; targets: string; effect: RunEffect; download: number; verified_version: string };

/** A row as a run, or an error when it does not hold together. Only guidance ("none") may have no steps: its reason is all there is. */
export function rowToRun(r: RunRow): RunDef {
  const run: RunDef = {
    guide_id: r.guide_id,
    steps: JSON.parse(r.steps),
    params: JSON.parse(r.params),
    targets: JSON.parse(r.targets),
    effect: r.effect,
    download: r.download === 1,
    verified_version: r.verified_version,
  };
  if (!Array.isArray(run.steps) || (!run.steps.length && run.effect !== "none") || !Array.isArray(run.params) || !Array.isArray(run.targets)) throw new Error("not a list");
  for (const s of run.steps) {
    if (s.do !== "open" && run.targets.find((t) => t.id === s.target)?.page !== s.page) throw new Error(`no place for ${s.target}`);
    if (s.param !== undefined && !run.params.some((p) => p.name === s.param)) throw new Error(`no condition ${s.param}`);
  }
  return run;
}

/** The runs an operator allowed, checked on the manifest's version, on pages this user sees. None when the app did not agree. */
export async function loadRuns(env: Env, appId: string, m: Manifest): Promise<Map<string, RunDef>> {
  const out = new Map<string, RunDef>();
  if (m.allow_run !== true) return out;
  const rows = await env.DB.prepare(
    `SELECT guide_id, steps, params, targets, effect, download, verified_version FROM guide_runs
     WHERE app_id = ? AND allowed = 1 AND effect <> 'none' AND verified_version = ? ORDER BY guide_id`,
  )
    .bind(appId, m.version)
    .all<RunRow>();
  const pages = new Set(m.pages.map((p) => p.id));
  for (const r of rows.results) {
    try {
      const run = rowToRun(r);
      if (run.steps.every((s) => pages.has(s.page))) out.set(run.guide_id, run);
    } catch (e) {
      console.error(`[mimo] run ${r.guide_id}: unreadable row (${(e as Error).message})`);
    }
  }
  return out;
}

// ---------- values ----------

const flat = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");

function realDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * The values as they will be typed, or the reason for the AI. Contact details (and what is left of them after masking)
 * are never typed: those fields become the user's.
 */
export function checkValues(run: RunDef, values: unknown, userFills: unknown): { ok: true; values: RunValues; user_fills: string[] } | { ok: false; error: string } {
  const no = (error: string) => ({ ok: false as const, error });
  const given = values ?? {};
  const fills = userFills ?? [];
  if (typeof given !== "object" || Array.isArray(given)) return no("values は、条件の名前と値の組（オブジェクト）で入れてください。");
  if (!Array.isArray(fills) || !fills.every((x) => typeof x === "string")) return no("user_fills は、条件の名前の配列で入れてください。");
  const names = run.params.map((p) => p.name);
  const unknown = [...Object.keys(given), ...fills].find((n) => !names.includes(n));
  if (unknown !== undefined) return no(names.length ? `条件「${unknown}」はありません。使えるのは ${names.join("、")} です。` : `条件「${unknown}」はありません。この手順に条件はありません。`);

  const out: RunValues = {};
  const user_fills: string[] = [];
  for (const p of run.params) {
    const v = (given as Record<string, unknown>)[p.name];
    if (v === undefined || v === null || (typeof v === "string" && !v.trim())) {
      if (fills.includes(p.name)) user_fills.push(p.name);
      else if (p.required) return no(`必須の条件「${p.label}」がありません。利用者に聞くか、user_fills に入れてください。`);
      continue;
    }
    if (p.kind === "bool") {
      if (typeof v !== "boolean") return no(`「${p.label}」は true か false にしてください。`);
      out[p.name] = v;
      continue;
    }
    if (p.kind === "date") {
      if (typeof v !== "string" || !realDate(v)) return no(`「${p.label}」は、実在する日付を YYYY-MM-DD の形で入れてください。`);
      out[p.name] = v;
      continue;
    }
    if (p.kind === "month") {
      if (typeof v !== "string" || !/^\d{4}-\d{2}$/.test(v) || !realDate(`${v}-01`)) return no(`「${p.label}」は、実在する月を YYYY-MM の形で入れてください。`);
      out[p.name] = v;
      continue;
    }
    if (typeof v !== "string") return no(`「${p.label}」は文字で入れてください。`);
    if (p.kind === "choice" && p.choices?.length) {
      const hit = p.choices.find((c) => flat(c) === flat(v));
      if (hit === undefined) return no(`「${p.label}」は、${p.choices.join("／")} のどれかにしてください。`);
      out[p.name] = hit;
      continue;
    }
    const text = p.long ? v.replace(/\r\n?/g, "\n") : v.replace(/\s*[\r\n]+\s*/g, " ").trim();
    const max = p.long ? TEXT_MAX.long : TEXT_MAX.line;
    if ([...text].length > max) return no(`「${p.label}」は${max}文字までにしてください。`);
    if (text.includes("***") || redact(text) !== text) user_fills.push(p.name);
    else out[p.name] = text;
  }
  return { ok: true, values: out, user_fills };
}

/** The user's one open plan. Nothing is done yet: only /v1/choose starts it. A wrong request leaves the plan before it. */
export function makePlan(store: ProposalStore, set: GuideSet, m: Manifest, input: unknown, now: number): { ok: true; plan: RunPlan; card: ClientPlan } | { ok: false; error: string } {
  const i = (input ?? {}) as Record<string, unknown>;
  const guide = set.guides.find((g) => g.id === i.guide_id);
  const run = guide && set.runs?.get(guide.id);
  if (!guide || !run) return { ok: false, error: "guide_id は「代わりに操作できる手順」にある id にしてください。" };
  const v = checkValues(run, i.values, i.user_fills);
  if (!v.ok) return v;
  const plan: RunPlan = {
    id: `r${++store.seq}`,
    run_id: crypto.randomUUID(),
    guide_id: guide.id,
    title: guide.title,
    version: run.verified_version,
    effect: run.effect,
    values: v.values,
    user_fills: v.user_fills,
    createdAt: now,
    status: "open",
  };
  const card = toClientPlan(plan, run, m);
  store.plan = { ...plan, card };
  return { ok: true, plan: store.plan, card };
}

/** True while the run would still do exactly what the card said, with values its conditions still accept. */
export function stillAsShown(plan: RunPlan, run: RunDef, m: Manifest): boolean {
  return checkValues(run, plan.values, plan.user_fills).ok && JSON.stringify(toClientPlan(plan, run, m)) === JSON.stringify(plan.card);
}

// ---------- what the user reads and the widget does ----------

const EFFECT_TEXT: Record<RunEffect, string> = {
  view: "データは変わりません。",
  change: "最後にデータが変わります。押す前にもう一度確認します。",
  unknown: "データが変わることがあります。押す前にもう一度確認します。",
  none: "",
};

function inWords(p: GuideParam, v: string | boolean): string {
  if (typeof v === "boolean") return v ? "印を付ける" : "印を外す";
  if (p.kind === "date") return v.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, "$1年$2月$3日");
  if (p.kind === "month") return v.replace(/^(\d+)-0?(\d+)$/, "$1年$2月");
  return v;
}

type Doing = { step: RunStep; target: Target | null; param?: GuideParam; value?: string | boolean };

/** The steps this plan really does: conditions left as the screen has them are dropped, the user's own become "user". */
function doings(plan: RunPlan, run: RunDef): Doing[] {
  const out: Doing[] = [];
  for (const step of run.steps) {
    const target = run.targets.find((t) => t.id === step.target) ?? null;
    const param = step.param === undefined ? undefined : run.params.find((p) => p.name === step.param);
    if (!param) out.push({ step, target });
    else if (plan.values[param.name] !== undefined) out.push({ step, target, param, value: plan.values[param.name] });
    else if (plan.user_fills.includes(param.name)) out.push({ step: { ...step, do: "user", say: "この欄だけお願いします。" }, target, param });
  }
  return out;
}

/** The card, written from the steps and the values. */
export function toClientPlan(plan: RunPlan, run: RunDef, m: Manifest): ClientPlan {
  const lines: string[] = [];
  let page = "";
  for (const { step, target, param, value } of doings(plan, run)) {
    if (step.page !== page) lines.push(`${m.pages.find((p) => p.id === step.page)?.name ?? step.page}の画面を開く`);
    page = step.page;
    if (step.do === "open") continue;
    if (step.do === "user") lines.push(param ? `${param.label}を、ご自分で入れる` : `${target!.label}を、ご自分で操作する`);
    else if (step.do === "click") lines.push(`［${target!.locator.name ?? target!.label}］を押す`);
    else if (typeof value === "boolean") lines.push(value ? `「${param!.label}」に印を付ける` : `「${param!.label}」の印を外す`);
    else lines.push(`${param!.label}を「${inWords(param!, value!)}」にする`);
  }
  const left = run.params.filter((p) => plan.values[p.name] === undefined && !plan.user_fills.includes(p.name));
  return { id: plan.id, title: plan.title, lines, notes: left.map((p) => `${p.label}: 画面の初めの値のまま`), effect: EFFECT_TEXT[plan.effect] };
}

function clientStep({ step, target }: Doing, m: Manifest): ClientGuide["steps"][number] {
  const p = m.pages.find((x) => x.id === step.page)!;
  const page = p.path === undefined ? { id: p.id, name: p.name } : { id: p.id, name: p.name, path: p.path };
  // A place to press moves on when it is pressed, a field with 「次へ」.
  const press = step.do === "click" || (step.do === "user" && !!target && !/^(textbox|date|combobox|checkbox)$/.test(target.locator.role ?? ""));
  return {
    page,
    target: target ? { id: target.id, label: target.label, kind: target.kind, locator: target.locator } : { id: "", label: p.name, kind: "one", locator: {} },
    say: step.say,
    advance: press ? "click" : "next",
  };
}

export function toClientRun(plan: RunPlan, run: RunDef, m: Manifest): ClientRun {
  const list = doings(plan, run);
  const steps = list.map((d, i): ClientRunStep => {
    const s: ClientRunStep = { ...clientStep(d, m), do: d.step.do };
    if (d.param && d.value !== undefined) {
      s.value = d.value;
      s.shown = { label: d.param.label, value: inWords(d.param, d.value) };
    }
    if (d.step.loads) s.loads = d.step.loads;
    if (d.step.do === "user" && !d.param) s.say = `ここはご自分でお願いします。\n${s.say}`; // in the middle of a run, it must be clear who presses
    if (i === list.length - 1 && d.step.do === "click" && plan.effect !== "view") s.commit = true;
    return s;
  });
  return { run_id: plan.run_id, id: plan.guide_id, title: plan.title, download: run.download, steps };
}

/** 「自分で操作する」: the same steps as an ordinary guide, with the values in words. Its places are not the guide's, so it reports no misses. */
export function toSelfGuide(plan: RunPlan, run: RunDef, m: Manifest): ClientGuide {
  const steps = doings(plan, run)
    .filter((d) => d.step.do !== "open")
    .map((d) => {
      const s = clientStep(d, m);
      return d.param && d.value !== undefined ? { ...s, say: `${s.say}（${inWords(d.param, d.value)}）` } : s;
    });
  return { id: plan.guide_id, title: plan.title, quiet: true, steps };
}

// ---------- the admin screen ----------

export const ASK_MAX = 60;
/** The reason of a run whose permission learning took away. */
export const RUN_CHANGED = "新しい版で変わったため、もう一度許可してください。";

export type AdminRun = {
  effect: RunEffect;
  /** What learning saw, in words. */
  reason: string | null;
  allowed: boolean;
  /** Allowing it takes one more check mark (its screen sounds like money, permissions or deleting). */
  warned: boolean;
  verified_version: string | null;
  download: boolean;
  /** label: the button's own words, a field's place, or the page it only opens. */
  lines: { do: RunStep["do"]; label: string; param?: string }[];
  params: GuideParam[];
  /** How often in 30 days the screen was not what the run expected. */
  mismatches: number;
};
export type RunPatch = { allowed?: boolean; ack?: boolean; params?: { name: string; ask: string; required: boolean }[] };

/** The run beside a guide; null when there is none (or its row cannot be read). */
export async function adminRun(env: Env, appId: string, guideId: string, now: number): Promise<AdminRun | null> {
  const r = await env.DB.prepare(
    `SELECT r.*, (SELECT COUNT(*) FROM run_log l WHERE l.app_id = r.app_id AND l.guide_id = r.guide_id AND l.outcome = 'mismatch' AND l.at >= ?3) AS mismatches
     FROM guide_runs r WHERE r.app_id = ?1 AND r.guide_id = ?2`,
  )
    .bind(appId, guideId, now - 30 * 86_400_000)
    .first<RunRow & { reason: string | null; allowed: number; warned: number; mismatches: number }>();
  if (!r) return null;
  let run: RunDef;
  try {
    run = rowToRun(r);
  } catch (e) {
    console.error(`[mimo] run ${guideId}: unreadable row (${(e as Error).message})`);
    return null;
  }
  return {
    effect: run.effect,
    reason: r.reason,
    allowed: r.allowed === 1,
    warned: r.warned === 1,
    verified_version: r.verified_version ?? null,
    download: run.download,
    lines: run.steps.map((s) => {
      const t = run.targets.find((x) => x.id === s.target);
      const label = !t ? s.page : s.do === "click" ? (t.locator.name ?? t.label) : t.label;
      return s.param === undefined ? { do: s.do, label } : { do: s.do, label, param: s.param };
    }),
    params: run.params,
    mismatches: r.mismatches,
  };
}

/** Allows a run or takes the permission back, and changes what is asked for a condition. Its steps change only by learning. */
export async function adminRunUpdate(
  env: Env,
  appId: string,
  guideId: string,
  patch: RunPatch,
  now: number,
): Promise<"ok" | "not_found" | "not_approved" | "effect_none" | "unverified" | "needs_ack" | "bad_params"> {
  const run = await adminRun(env, appId, guideId, now);
  if (!run) return "not_found";
  if (patch.params?.some((x) => !run.params.some((p) => p.name === x.name))) return "bad_params";
  if (patch.allowed) {
    if (run.effect === "none") return "effect_none";
    if (!run.verified_version) return "unverified";
    const g = await env.DB.prepare("SELECT status FROM guides WHERE app_id = ? AND id = ?").bind(appId, guideId).first<{ status: string }>();
    if (g?.status !== "approved") return "not_approved";
    if (run.warned && !patch.ack) return "needs_ack";
  }
  const sets: string[] = ["updated_at = ?"];
  const binds: unknown[] = [now];
  if (patch.allowed !== undefined) sets.push("allowed = ?"), binds.push(patch.allowed ? 1 : 0);
  if (patch.allowed) sets.push("reason = NULLIF(TRIM(REPLACE(COALESCE(reason, ''), ?, '')), '')"), binds.push(RUN_CHANGED);
  if (patch.params) {
    const words = new Map(patch.params.map((x) => [x.name, { ask: x.ask, required: x.required }]));
    sets.push("params = ?"), binds.push(JSON.stringify(run.params.map((p) => ({ ...p, ...words.get(p.name) }))));
  }
  await env.DB.prepare(`UPDATE guide_runs SET ${sets.join(", ")} WHERE app_id = ? AND guide_id = ?`).bind(...binds, appId, guideId).run();
  return "ok";
}
