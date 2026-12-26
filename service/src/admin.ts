// The service operator's admin API (/v1/admin/*), used by the page at /admin/.
// It is on only when ADMIN_TOKEN is set, and every call needs that token.
import { accountsAdmin } from "./accounts-admin";
import { loadAiSettings, parseAiSettings, saveAiSettings } from "./ai-settings";
import { sameBytes } from "./auth";
import { monthRange } from "./budget";
import type { Env } from "./contract";
import { GUIDE_LIMITS, adminGuideDetail, adminGuideList, adminGuideUpdate, type GuidePatch } from "./guides";
import { getApp } from "./apps";
import { defaultLearnModel, LEARN_TEXT } from "./learn-run";
import { getLearnAccount, getShot, kickLearner, learnCredentials, learnSecretName, listRuns, monthLearnCost, queueRun, saveLearnAccount, type LearnAccount } from "./learn-store";
import { MODELS, PRESETS, modelInfo } from "./models";
import { listRequests, setRequestDone } from "./requests";
import { adminRunUpdate, ASK_MAX, type RunPatch } from "./runs";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const enc = new TextEncoder();

/** Answers /v1/admin/* requests; null for any other path. */
export type AdminDeps = { kick: (env: Env, appId: string) => Promise<void> };

export async function handleAdmin(req: Request, env: Env, now: number, deps: AdminDeps = { kick: kickLearner }): Promise<Response | null> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/v1/admin/")) return null;
  if (!env.ADMIN_TOKEN) return json({ error: "not_found" }, 404);
  const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  if (!sameBytes(enc.encode(given), enc.encode(env.ADMIN_TOKEN))) return json({ error: "unauthorized" }, 401);

  if (url.pathname === "/v1/admin/ai") {
    if (req.method === "GET") return json(await overview(env, now));
    if (req.method === "PUT") {
      const s = parseAiSettings(await req.json().catch(() => null));
      if ("error" in s) return json(s, 400);
      await saveAiSettings(env, s, now);
      return json(await overview(env, now));
    }
  }
  if (url.pathname === "/v1/admin/guides" && req.method === "GET") return json(await adminGuideList(env, url.searchParams.get("app"), now));
  const one = url.pathname.match(/^\/v1\/admin\/guides\/([^/]+)\/([^/]+)$/);
  if (one) {
    const [app, id] = [decodeURIComponent(one[1]), decodeURIComponent(one[2])];
    if (req.method === "PATCH") {
      const patch = parseGuidePatch(await req.json().catch(() => null));
      if ("error" in patch) return json(patch, 400);
      const r = await adminGuideUpdate(env, app, id, patch, now);
      if (r === "not_found") return json({ error: "not_found" }, 404);
      if (r === "bad_says") return json({ error: "says は手順の数と同じ数にしてください。" }, 400);
      if (r === "unverified") return json({ error: "確かめられていない手順は使えません。" }, 400);
    } else if (req.method !== "GET") {
      return json({ error: "not_found" }, 404);
    }
    const d = await adminGuideDetail(env, app, id, now);
    return d ? json(d) : json({ error: "not_found" }, 404);
  }
  const run = url.pathname.match(/^\/v1\/admin\/runs\/([^/]+)\/([^/]+)$/);
  if (run && req.method === "PATCH") {
    const [app, id] = [decodeURIComponent(run[1]), decodeURIComponent(run[2])];
    const patch = parseRunPatch(await req.json().catch(() => null));
    if ("error" in patch) return json(patch, 400);
    const r = await adminRunUpdate(env, app, id, patch, now);
    if (r === "not_found") return json({ error: "not_found" }, 404);
    if (r !== "ok") return json({ error: RUN_REFUSED[r] }, 400);
    const d = await adminGuideDetail(env, app, id, now);
    return d ? json(d) : json({ error: "not_found" }, 404);
  }
  if (url.pathname === "/v1/admin/requests" && req.method === "GET") {
    const app = url.searchParams.get("app");
    return app ? json({ requests: await listRequests(env, app) }) : json({ error: "アプリを指定してください。" }, 400);
  }
  const wish = url.pathname.match(/^\/v1\/admin\/requests\/(\d{1,15})$/);
  if (wish && req.method === "PATCH") {
    const body = (await req.json().catch(() => null)) as { done?: unknown } | null;
    if (typeof body?.done !== "boolean") return json({ error: "done は true か false にしてください。" }, 400);
    const id = Number(wish[1]);
    return (await setRequestDone(env, id, body.done)) ? json({ id, done: body.done }) : json({ error: "not_found" }, 404);
  }
  if (url.pathname.startsWith("/v1/admin/learn")) return learnAdmin(req, url, env, now, deps);
  const accounts = await accountsAdmin(req, url, env, now);
  if (accounts) return accounts;
  return json({ error: "not_found" }, 404);
}

// ---------- learning ----------

async function learnAdmin(req: Request, url: URL, env: Env, now: number, deps: AdminDeps): Promise<Response> {
  if (url.pathname === "/v1/admin/learn" && req.method === "GET") {
    const apps = (await env.DB.prepare("SELECT app_id, manifest_version FROM apps ORDER BY app_id").all<{ app_id: string; manifest_version: string | null }>()).results;
    const app = url.searchParams.get("app") ?? apps[0]?.app_id ?? null;
    if (!app || !apps.some((a) => a.app_id === app)) return json({ error: "not_found" }, 404);
    const current = apps.find((a) => a.app_id === app)!.manifest_version;
    const stale = await env.DB.prepare("SELECT COUNT(*) AS n FROM guides WHERE app_id = ? AND status = 'approved' AND verified_version IS NOT ?")
      .bind(app, current)
      .first<{ n: number }>();
    const provider = (await loadAiSettings(env)).provider;
    return json({
      app,
      account: await getLearnAccount(env, app),
      credentials_set: learnCredentials(env, app) !== null,
      secret_name: learnSecretName(app),
      models: MODELS.filter((m) => !m.short).map((m) => ({ id: m.id, provider: m.provider, label: m.label })),
      default_model: defaultLearnModel(provider),
      month_cost_yen: Math.round((await monthLearnCost(env, app, now)) * 100) / 100,
      runs: await listRuns(env, app),
      stale: stale?.n ?? 0,
    });
  }
  const m = url.pathname.match(/^\/v1\/admin\/learn\/([^/]+)\/(account|start|shots\/([^/]+))$/);
  if (!m) return json({ error: "not_found" }, 404);
  const appId = decodeURIComponent(m[1]);
  const app = await getApp(env, appId);
  if (!app) return json({ error: "not_found" }, 404);

  if (m[2] === "account" && req.method === "PUT") {
    const a = parseLearnAccount(await req.json().catch(() => null), appId, app.origin);
    if ("error" in a) return json(a, 400);
    await saveLearnAccount(env, a, now);
    return json(await getLearnAccount(env, appId));
  }
  if (m[2] === "start" && req.method === "POST") {
    if (!(await getLearnAccount(env, appId))) return json({ error: LEARN_TEXT.noAccount }, 400);
    if (!learnCredentials(env, appId)) return json({ error: `ログイン情報（${learnSecretName(appId)}）が設定されていません。` }, 400);
    const r = await queueRun(env, appId, "manual", null, now);
    if ("error" in r) {
      if (r.error !== "busy") return json({ error: LEARN_TEXT.noAccount }, 400);
      await deps.kick(env, appId); // wakes a run whose alarm was lost; an alarm already set is left as it is
      return json({ error: LEARN_TEXT.busy }, 409);
    }
    await deps.kick(env, appId);
    return json(r, 202);
  }
  if (m[3] && req.method === "GET") {
    const shot = await getShot(env, appId, decodeURIComponent(m[3]));
    if (!shot) return json({ error: "not_found" }, 404);
    return new Response(shot.image, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Shot-At": String(shot.at) } });
  }
  return json({ error: "not_found" }, 404);
}

const field = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max;

/** The learning account as the admin entered it. The login page must be on the app's own address (the password goes there). */
export function parseLearnAccount(b: unknown, appId: string, appOrigin: string): LearnAccount | { error: string } {
  if (typeof b !== "object" || b === null || Array.isArray(b)) return { error: "本文が読めません。" };
  const x = b as Record<string, unknown>;
  let login: URL;
  try {
    login = new URL(String(x.login_url));
  } catch {
    return { error: "ログイン画面の URL が読めません。" };
  }
  if (!/^https?:$/.test(login.protocol)) return { error: "ログイン画面の URL は http か https にしてください。" };
  if (login.origin !== new URL(appOrigin).origin) return { error: "ログイン画面は、アプリと同じアドレスにしてください。" };
  if (!field(x.tenant_id, 100) || !field(x.user_id, 100)) return { error: "会社と利用者の ID は1〜100文字にしてください。" };
  const tokenPath = x.token_path === undefined || x.token_path === null || x.token_path === "" ? "/mimo/token" : x.token_path;
  if (typeof tokenPath !== "string" || !tokenPath.startsWith("/") || tokenPath.length > 200) return { error: "通行証の受け口は / で始まる200文字までにしてください。" };
  let fields: LearnAccount["login_fields"] = null;
  if (x.login_fields !== undefined && x.login_fields !== null) {
    const f = x.login_fields as Record<string, unknown>;
    if (typeof f !== "object" || Array.isArray(f)) return { error: "ログイン画面の見つけ方が読めません。" };
    fields = {};
    for (const k of ["user", "password", "submit"] as const) {
      if (f[k] === undefined || f[k] === null || f[k] === "") continue;
      if (!field(f[k], 200)) return { error: "ログイン画面の見つけ方は、それぞれ200文字までの CSS にしてください。" };
      fields[k] = (f[k] as string).trim();
    }
    if (!Object.keys(fields).length) fields = null;
  }
  let model: string | null = null;
  if (x.model !== undefined && x.model !== null && x.model !== "") {
    const info = typeof x.model === "string" ? modelInfo(x.model) : undefined;
    if (!info || info.id !== x.model || info.short) return { error: "学習に使うモデルは、一覧の小さくないモデルから選んでください。" };
    model = info.id;
  }
  const cap = x.cap_yen === undefined || x.cap_yen === null || x.cap_yen === "" ? 3000 : x.cap_yen; // an empty field keeps the default
  if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 0 || cap > 1_000_000) return { error: "月の上限は 0〜1,000,000 円の整数にしてください。" };
  return {
    app_id: appId,
    login_url: login.toString(),
    tenant_id: (x.tenant_id as string).trim(),
    user_id: (x.user_id as string).trim(),
    token_path: tokenPath,
    login_fields: fields,
    model,
    cap_yen: cap,
  };
}

const text = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && [...v].length <= max;

/** What the admin may change on a guide: use it or not, and its words. */
export function parseGuidePatch(b: unknown): GuidePatch | { error: string } {
  if (typeof b !== "object" || b === null || Array.isArray(b)) return { error: "本文が読めません。" };
  const x = b as Record<string, unknown>;
  const out: GuidePatch = {};
  if (x.status !== undefined) {
    if (x.status !== "approved" && x.status !== "disabled") return { error: "status は approved か disabled にしてください。" };
    out.status = x.status;
  }
  if (x.title !== undefined) {
    if (!text(x.title, GUIDE_LIMITS.title)) return { error: `題名は1〜${GUIDE_LIMITS.title}文字にしてください。` };
    out.title = (x.title as string).trim();
  }
  if (x.phrases !== undefined) {
    if (!Array.isArray(x.phrases) || x.phrases.length > GUIDE_LIMITS.phrases || !x.phrases.every((p) => text(p, GUIDE_LIMITS.phrase))) {
      return { error: `言い換えは${GUIDE_LIMITS.phrases}個まで、それぞれ1〜${GUIDE_LIMITS.phrase}文字にしてください。` };
    }
    out.phrases = (x.phrases as string[]).map((p) => p.trim());
  }
  if (x.says !== undefined) {
    if (!Array.isArray(x.says) || !x.says.every((s) => text(s, GUIDE_LIMITS.say))) return { error: `吹き出しの一言は1〜${GUIDE_LIMITS.say}文字にしてください。` };
    out.says = (x.says as string[]).map((s) => s.trim());
  }
  if (x.related_action !== undefined) {
    if (x.related_action !== null) return { error: "ミモのボタンとの結び付きは、外すことだけできます。" };
    out.related_action = null;
  }
  if (!Object.keys(out).length) return { error: "変える項目がありません。" };
  return out;
}

const RUN_REFUSED = {
  not_approved: "先に、この手順を［使う］にしてください。",
  effect_none: "この手順は案内だけに使えます。",
  unverified: "確かめられていない手順は使えません。",
  needs_ack: "お金・権限・削除にかかわる作業かもしれません。そのデータが変わらないことを確かめて、印を付けてください。",
  bad_params: "この手順にない条件が混ざっています。",
} as const;

/** What the admin may change on a run: allow it or not, and what is asked for a condition. */
export function parseRunPatch(b: unknown): RunPatch | { error: string } {
  if (typeof b !== "object" || b === null || Array.isArray(b)) return { error: "本文が読めません。" };
  const x = b as Record<string, unknown>;
  const out: RunPatch = {};
  for (const k of ["allowed", "ack"] as const) {
    if (x[k] === undefined) continue;
    if (typeof x[k] !== "boolean") return { error: `${k} は true か false にしてください。` };
    out[k] = x[k];
  }
  if (x.params !== undefined) {
    const ok = Array.isArray(x.params) && x.params.every((p) => typeof p === "object" && p !== null && typeof p.name === "string" && text(p.ask, ASK_MAX) && typeof p.required === "boolean");
    if (!ok) return { error: `聞く文は1〜${ASK_MAX}文字、必須かどうかは true か false にしてください。` };
    out.params = (x.params as { name: string; ask: string; required: boolean }[]).map((p) => ({ name: p.name, ask: p.ask.trim(), required: p.required }));
  }
  if (out.allowed === undefined && !out.params) return { error: "変える項目がありません。" };
  return out;
}

async function overview(env: Env, now: number) {
  const [start, end] = monthRange(now);
  const usage = await env.DB.prepare(
    "SELECT model, COUNT(*) AS calls, ROUND(SUM(cost_yen), 2) AS yen FROM usage_ledger WHERE at >= ? AND at < ? GROUP BY model ORDER BY yen DESC",
  )
    .bind(start, end)
    .all<{ model: string; calls: number; yen: number }>();
  return {
    settings: await loadAiSettings(env),
    models: MODELS.map((m) => ({ id: m.id, provider: m.provider, label: m.label, short: m.short, input: m.rates.input, output: m.rates.output })),
    presets: PRESETS,
    // Only whether each key is set: the keys never leave the service.
    keys: { anthropic: Boolean(env.ANTHROPIC_API_KEY), openai: Boolean(env.OPENAI_API_KEY) },
    usage: usage.results,
  };
}
