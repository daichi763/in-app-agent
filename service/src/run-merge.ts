// Which runs learning replays, and what becomes of them (guide_runs). Nothing here touches a guide or its places:
// a guide in use stays in use whatever becomes of the run beside it.
import type { Env } from "./contract";
import type { Guide, Target } from "./guides";
import type { Draft } from "./learn-draft";
import type { CheckResult } from "./learn-merge";
import type { BadRun, RunDraft } from "./run-draft";
import type { RunOutcome } from "./run-effect";
import { RUN_CHANGED, rowToRun, type GuideParam, type RunEffect, type RunRow, type RunStep } from "./runs";

type Source = "stored" | "draft";
type Was = { effect: RunEffect; warned: boolean };
export type StoredRun = RunDraft & Was & { allowed: boolean };
/** was: what the operator allowed, when there is such a run. */
export type Replays = { guide_id: string; was?: Was; tries: { source: Source; run: RunDraft }[] };
export type RunResult = { guide_id: string; source: Source; run: RunDraft; outcome: RunOutcome; found: Target[] };

/** The runs there are, without those that have nothing to replay (a draft that did not hold) or cannot be read. */
export async function storedRuns(env: Env, appId: string): Promise<StoredRun[]> {
  const rows = await env.DB.prepare("SELECT * FROM guide_runs WHERE app_id = ? ORDER BY guide_id").bind(appId).all<RunRow & { allowed: number; warned: number }>();
  return rows.results.flatMap((r) => {
    try {
      const { guide_id, steps, params, targets, effect } = rowToRun(r);
      return steps.length ? [{ guide_id, steps, params, targets, effect, allowed: r.allowed === 1, warned: r.warned === 1 }] : [];
    } catch {
      return []; // a new draft may take its place
    }
  });
}

/** What to replay for each guide, in order. A guide set aside by a person gets nothing. */
export function planReplays(stored: StoredRun[], draft: Draft | null, guides: Guide[]): Replays[] {
  const status = new Map(guides.map((g) => [g.id, g.status]));
  const news = new Map((draft?.runs ?? []).map((r) => [r.guide_id, r]));
  const drafted = new Set(draft?.guides.map((g) => g.id));
  // Beside a guide that is neither in use nor drafted again, a run is of no use to anyone.
  const olds = new Map(stored.filter((r) => status.get(r.guide_id) === "approved" || drafted.has(r.guide_id) || news.has(r.guide_id)).map((r) => [r.guide_id, r]));
  return [...new Set([...olds.keys(), ...news.keys()])].flatMap((guide_id): Replays[] => {
    if (status.get(guide_id) === "disabled") return [];
    const old = olds.get(guide_id);
    const fresh = news.get(guide_id);
    const tries: Replays["tries"] = [];
    if (fresh) tries.push({ source: "draft", run: fresh });
    if (!old) return [{ guide_id, tries }];
    const { effect, warned, allowed, ...run } = old;
    tries.push({ source: "stored", run });
    return [allowed ? { guide_id, was: { effect, warned }, tries: tries.reverse() } : { guide_id, tries }];
  });
}

/** What the steps do. How often the screen read data on the way (loads) may differ from one time to the next. */
const doing = (steps: RunStep[]) => JSON.stringify(steps.map(({ loads: _, ...s }) => s));
/** True when what the operator allowed still does the same thing in the same way. */
const holds = (was: Was, r: RunResult): boolean =>
  r.source === "stored" &&
  r.outcome.effect === was.effect &&
  (!r.outcome.warned || was.warned) &&
  doing(r.outcome.steps) === doing(r.run.steps);

/** Whether the next try of this guide is needed, after the results so far. */
export function wantsNext(entry: Replays, results: RunResult[]): boolean {
  const done = results.filter((r) => r.guide_id === entry.guide_id);
  const last = done.at(-1);
  if (done.length >= entry.tries.length) return false;
  if (!last) return true;
  return entry.was && last.source === "stored" ? !holds(entry.was, last) : last.outcome.effect === "none";
}

/**
 * Checks that failed only for places an earlier press may bring up pass when the replays reached them all.
 * runs null: nothing could be pressed this time, so nobody knows.
 */
export function foundInReplay(results: Map<string, CheckResult>, runs: RunResult[] | null): Map<string, CheckResult> {
  const place = ({ page, locator: l }: Target) => JSON.stringify([page, l.mark ?? null, l.role ?? null, l.name ?? null, l.near ?? null, l.css ?? null]);
  const seen = new Set((runs ?? []).flatMap((r) => r.found.map(place)));
  return new Map(
    [...results].map(([key, r]): [string, CheckResult] => {
      if (r.ok || !r.missing?.length) return [key, r];
      if (!runs) return [key, { ...r, unsure: true }];
      return [key, r.missing.every((t) => seen.has(place(t))) ? { ok: true, boxes: r.boxes ?? {} } : r];
    }),
  );
}

type Row = RunRow & { allowed: number; warned: number };
/** The operator may have changed a question while learning ran: only what learning sees is taken over. */
function askedNow(row: Row, seen: GuideParam[]): GuideParam[] {
  const long = new Set(seen.filter((p) => p.long).map((p) => p.name));
  return (JSON.parse(row.params) as GuideParam[]).map(({ long: _, ...p }) => (long.has(p.name) ? { ...p, long: true } : p));
}

/** Saves what the replays showed. Call it after applyLearning, which writes the guides the runs belong to. */
export async function applyRuns(env: Env, appId: string, version: string, results: RunResult[], bad: BadRun[], now: number): Promise<{ runs: number; runs_none: number; runs_lost: number }> {
  const [gr, rr] = await env.DB.batch([
    env.DB.prepare("SELECT id FROM guides WHERE app_id = ? AND status <> 'disabled'").bind(appId),
    env.DB.prepare("SELECT * FROM guide_runs WHERE app_id = ?").bind(appId),
  ]);
  const guides = new Set((gr.results as { id: string }[]).map((g) => g.id));
  const rows = new Map((rr.results as Row[]).map((r) => [r.guide_id, r]));
  const sum = { runs: 0, runs_none: 0, runs_lost: 0 };
  const stmts: D1PreparedStatement[] = [];

  const replayed = new Set(results.map((r) => r.guide_id));
  for (const id of replayed) {
    if (!guides.has(id)) continue;
    const row = rows.get(id);
    const done = results.filter((r) => r.guide_id === id);
    const held = row && done.find((r) => holds({ effect: row.effect, warned: row.warned === 1 }, r));
    // Otherwise the newest that works; when none does, the newest with its reason.
    const byNew = [...done].sort((a, b) => a.source.localeCompare(b.source));
    const best = held ?? byNew.find((r) => r.outcome.effect !== "none") ?? byNew[0];
    const o = best.outcome;
    const lost = row?.allowed === 1 && !held;
    if (o.effect === "none") sum.runs_none++;
    else sum.runs++;
    if (lost) sum.runs_lost++;
    const reason = [lost && o.effect !== "none" ? RUN_CHANGED : "", o.reason ?? ""].filter(Boolean).join(" ") || null;
    const params = best.source === "stored" && row ? askedNow(row, o.params) : o.params;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO guide_runs (app_id, guide_id, steps, params, targets, effect, download, warned, reason, verified_version, allowed, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11)
         ON CONFLICT (app_id, guide_id) DO UPDATE SET steps = excluded.steps, params = excluded.params, targets = excluded.targets, effect = excluded.effect,
           download = excluded.download, warned = excluded.warned, reason = excluded.reason, verified_version = excluded.verified_version,
           allowed = CASE WHEN ?12 = 1 THEN allowed ELSE 0 END, updated_at = excluded.updated_at`,
      ).bind(appId, id, JSON.stringify(o.steps), JSON.stringify(params), JSON.stringify(best.run.targets), o.effect, o.download ? 1 : 0, o.warned ? 1 : 0, reason, version, now, held ? 1 : 0),
    );
  }

  const told = new Set<string>();
  for (const b of bad) {
    const row = rows.get(b.guide_id);
    if (!guides.has(b.guide_id) || replayed.has(b.guide_id) || told.has(b.guide_id) || (row && row.steps !== "[]")) continue;
    told.add(b.guide_id);
    sum.runs_none++;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO guide_runs (app_id, guide_id, steps, params, targets, effect, reason, updated_at) VALUES (?, ?, '[]', '[]', '[]', 'none', ?, ?)
         ON CONFLICT (app_id, guide_id) DO UPDATE SET reason = excluded.reason, updated_at = excluded.updated_at`,
      ).bind(appId, b.guide_id, b.reason, now),
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  return sum;
}
