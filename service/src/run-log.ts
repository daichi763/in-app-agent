// What Mimo operated for whom (run_log). Never the values, only the guide, how it went and at which step it stopped.
import type { Env, Passport } from "./contract";
import type { RunPlan } from "./runs";

const KEEP_MS = 30 * 86_400_000;

export type RunOutcome = "finished" | "stopped_by_user" | "mismatch" | "handed_over";
export const RUN_OUTCOMES: ReadonlySet<string> = new Set<RunOutcome>(["finished", "stopped_by_user", "mismatch", "handed_over"]);

/** Written before the run starts. Starting the same plan again (its state was lost right after) keeps the first row. */
export async function logStart(env: Env, p: Passport, plan: RunPlan, now: number): Promise<void> {
  await env.DB.prepare("INSERT INTO run_log (run_id, at, app_id, tenant_id, user_id, guide_id, title, effect) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id) DO NOTHING")
    .bind(plan.run_id, now, p.app_id, p.tenant_id, p.user_id, plan.guide_id, plan.title, plan.effect)
    .run();
}

/** Writes that the last press is allowed. False when it was allowed before: this row, not the room, is what makes it once. */
export async function logCommit(env: Env, runId: string, now: number): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE run_log SET committed_at = ? WHERE run_id = ? AND committed_at IS NULL").bind(now, runId).run();
  return r.meta.changes === 1;
}

export async function logEnd(env: Env, runId: string, outcome: RunOutcome, step: number, now: number): Promise<void> {
  await env.DB.prepare("UPDATE run_log SET outcome = ?, step = ?, ended_at = ? WHERE run_id = ? AND ended_at IS NULL").bind(outcome, step, now, runId).run();
}

/** Run logs hold tenant and user ids: they go after 30 days. */
export async function purgeRuns(env: Env, now: number): Promise<void> {
  await env.DB.prepare("DELETE FROM run_log WHERE at < ?").bind(now - KEEP_MS).run();
}
