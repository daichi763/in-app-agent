// Learning how an app is used: the learning account, the runs and the screenshots, in D1.
import { monthRange } from "./budget";
import type { Env } from "./contract";

export type LoginFields = { user?: string; password?: string; submit?: string };
export type LearnAccount = {
  app_id: string;
  login_url: string;
  tenant_id: string;
  user_id: string;
  token_path: string;
  login_fields: LoginFields | null;
  model: string | null;
  cap_yen: number;
};
export type LearnRun = {
  id: number;
  app_id: string;
  trigger: "manual" | "version";
  version: string | null;
  status: "queued" | "running" | "done" | "failed";
  attempts: number;
  error: string | null;
  summary: string | null;
  cost_yen: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** The stage a running run is at (scan, draft, check, save). */
  stage?: string | null;
};

type AccountRow = Omit<LearnAccount, "login_fields"> & { login_fields: string | null };

export async function getLearnAccount(env: Env, appId: string): Promise<LearnAccount | null> {
  const r = await env.DB.prepare("SELECT app_id, login_url, tenant_id, user_id, token_path, login_fields, model, cap_yen FROM learn_accounts WHERE app_id = ?")
    .bind(appId)
    .first<AccountRow>();
  if (!r) return null;
  let fields: LoginFields | null = null;
  try {
    fields = r.login_fields ? (JSON.parse(r.login_fields) as LoginFields) : null;
  } catch {
    fields = null;
  }
  return { ...r, login_fields: fields };
}

export async function saveLearnAccount(env: Env, a: LearnAccount, now: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO learn_accounts (app_id, login_url, tenant_id, user_id, token_path, login_fields, model, cap_yen, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (app_id) DO UPDATE SET login_url = excluded.login_url, tenant_id = excluded.tenant_id, user_id = excluded.user_id,
       token_path = excluded.token_path, login_fields = excluded.login_fields, model = excluded.model, cap_yen = excluded.cap_yen, updated_at = excluded.updated_at`,
  )
    .bind(a.app_id, a.login_url, a.tenant_id, a.user_id, a.token_path, a.login_fields ? JSON.stringify(a.login_fields) : null, a.model, a.cap_yen, now)
    .run();
}

/** "shiftnote" → "LEARN_LOGIN_SHIFTNOTE"; "my-app" → "LEARN_LOGIN_MY_APP". */
export function learnSecretName(appId: string): `LEARN_LOGIN_${string}` {
  return `LEARN_LOGIN_${appId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/** The learning account's login, from the service secret. Null when unset or malformed. */
export function learnCredentials(env: Env, appId: string): { id: string; password: string } | null {
  const name = learnSecretName(appId);
  if (!name.startsWith("LEARN_LOGIN_")) return null;
  const raw = env[name];
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as { id?: unknown; password?: unknown };
    if (typeof v.id !== "string" || typeof v.password !== "string" || !v.id || !v.password) return null;
    return { id: v.id, password: v.password };
  } catch {
    return null;
  }
}

export async function monthLearnCost(env: Env, appId: string, now: number): Promise<number> {
  const [start, end] = monthRange(now);
  const r = await env.DB.prepare("SELECT COALESCE(SUM(cost_yen), 0) AS c FROM learn_runs WHERE app_id = ? AND created_at >= ? AND created_at < ?")
    .bind(appId, start, end)
    .first<{ c: number }>();
  return r?.c ?? 0;
}

export type QueueError = "no_account" | "busy" | "same_version" | "over_cap";

const OVER_CAP = "今月の学習の上限に達しました。"; // same sentence as LEARN_TEXT.overCap (learn-run imports this file)

/**
 * What learning by itself skips (?1 app, ?2 version): a version it already took up once, and the one learned last, by hand
 * too: the first user after ［学習する］ would otherwise start the same learning again. An older one learned by hand is not
 * skipped: the guides were checked on another version since.
 */
const LEARNED = `(EXISTS (SELECT 1 FROM learn_runs WHERE app_id = ?1 AND trigger = 'version' AND version IS ?2)
  OR (SELECT version FROM learn_runs WHERE app_id = ?1 AND status = 'done' ORDER BY id DESC LIMIT 1) IS ?2)`;

export async function queueRun(
  env: Env,
  appId: string,
  trigger: "manual" | "version",
  version: string | null,
  now: number,
): Promise<{ id: number } | { error: QueueError }> {
  const account = await getLearnAccount(env, appId);
  if (!account) return { error: "no_account" };
  if (trigger === "version") {
    const seen = await env.DB.prepare(`SELECT 1 WHERE ${LEARNED}`).bind(appId, version).first();
    if (seen) return { error: "same_version" };
    if ((await monthLearnCost(env, appId, now)) >= account.cap_yen) {
      // Leave a line in the run list so the admin sees why the relearn did not run (the version is not queued again).
      await env.DB.prepare(
        "INSERT INTO learn_runs (app_id, trigger, version, status, error, created_at, finished_at) VALUES (?, 'version', ?, 'failed', ?, ?, ?)",
      )
        .bind(appId, version, OVER_CAP, now, now)
        .run();
      return { error: "over_cap" };
    }
  }
  // One statement, so two callers at once cannot both queue.
  const r = await env.DB.prepare(
    `INSERT INTO learn_runs (app_id, trigger, version, status, created_at)
     SELECT ?1, ?3, ?2, 'queued', ?4
     WHERE NOT EXISTS (SELECT 1 FROM learn_runs WHERE app_id = ?1 AND status IN ('queued','running'))
       AND (?3 = 'manual' OR NOT ${LEARNED})`,
  )
    .bind(appId, version, trigger, now)
    .run();
  if (!r.meta.changes) {
    const busy = await env.DB.prepare("SELECT 1 FROM learn_runs WHERE app_id = ? AND status IN ('queued','running')").bind(appId).first();
    return { error: busy ? "busy" : "same_version" };
  }
  return { id: Number(r.meta.last_row_id) };
}

/** Wakes the app's Learner, if the service has one. */
export async function kickLearner(env: Env, appId: string): Promise<void> {
  if (!env.LEARNER) return;
  await env.LEARNER.get(env.LEARNER.idFromName(appId)).fetch("https://learner/kick", { method: "POST", body: JSON.stringify({ app_id: appId }) });
}

/** The app's manifest version changed: learn again, once per version (LEARNED). */
export async function onVersionChange(env: Env, appId: string, version: string): Promise<void> {
  const r = await queueRun(env, appId, "version", version, Date.now());
  if ("id" in r) await kickLearner(env, appId);
}

export async function listRuns(env: Env, appId: string, limit = 10): Promise<LearnRun[]> {
  const r = await env.DB.prepare(
    `SELECT id, app_id, trigger, version, status, attempts, error, summary, cost_yen, created_at, started_at, finished_at,
       json_extract(state, '$.stage') AS stage
     FROM learn_runs WHERE app_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
  )
    .bind(appId, limit)
    .all<LearnRun>();
  return r.results;
}

export async function saveShot(env: Env, appId: string, page: string, version: string | null, jpeg: Uint8Array, width: number, height: number, now: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO learn_shots (app_id, page, version, at, image, width, height) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (app_id, page) DO UPDATE SET version = excluded.version, at = excluded.at, image = excluded.image, width = excluded.width, height = excluded.height`,
  )
    .bind(appId, page, version, now, jpeg, width, height)
    .run();
}

/** Drops the pictures of what presses brought up ("<page>~<n>"): the next learning takes its own. */
export async function dropPressShots(env: Env, appId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM learn_shots WHERE app_id = ? AND instr(page, '~') > 0").bind(appId).run();
}

export async function getShot(env: Env, appId: string, page: string): Promise<{ image: ArrayBuffer; width: number; height: number; version: string | null; at: number } | null> {
  const r = await env.DB.prepare("SELECT image, width, height, version, at FROM learn_shots WHERE app_id = ? AND page = ?")
    .bind(appId, page)
    .first<{ image: ArrayBuffer | number[]; width: number; height: number; version: string | null; at: number }>();
  if (!r) return null;
  const image = Array.isArray(r.image) ? new Uint8Array(r.image).buffer : r.image;
  return { ...r, image };
}
