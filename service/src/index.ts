import { handleAdmin } from "./admin";
import { handleAccounts } from "./accounts-api";
import { AuthError, appSecret, verifyPassport } from "./auth";
import { AppClient, AppError, cachedManifest, getApp, isRegisteredOrigin, verifyAppRequest } from "./apps";
import { purgeMisses, recordMiss } from "./guides";
import { redact } from "./redact";
import { purgeRequests } from "./requests";
import { purgeRuns, RUN_OUTCOMES } from "./run-log";
import type { Env, Passport, Trigger, View } from "./contract";
import { CALLER_HEADER, RETENTION_MS, hubName, roomName, type Caller } from "./session";
import { ADMIN_HEADER } from "./hub";

export { MimoSession } from "./session";
export { TenantHub } from "./hub";
export { Learner } from "./learner";

export const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** Checks the Bearer passport against the key of the app it names. */
async function authenticate(req: Request, env: Env): Promise<Caller | Response> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "passport_invalid" }, 401);
  let appId = "";
  try {
    appId = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")))?.app_id ?? "";
  } catch {
    return json({ error: "passport_invalid" }, 401);
  }
  const app = typeof appId === "string" ? await getApp(env, appId) : null;
  if (!app) return json({ error: "passport_invalid" }, 401);
  try {
    const passport: Passport = await verifyPassport(token, (id) => (id === app.app_id ? appSecret(env, app.secret_name) : undefined));
    return { passport, token, app };
  } catch (e) {
    if (e instanceof AuthError) return json({ error: e.code }, 401);
    throw e;
  }
}

const TRIGGER_KINDS = new Set(["login", "user_message", "action_result", "external_event"]);
const MAX_TEXT = 2000;
const str = (v: unknown, max = MAX_TEXT) => typeof v === "string" && v.length <= max;

function validTrigger(t: any): t is Trigger {
  if (!t || !TRIGGER_KINDS.has(t.kind)) return false;
  if (t.kind === "login") {
    if (typeof t.page !== "string") return false;
    t.page = t.page.slice(0, 100); // a long document title is cut, not refused
    return true;
  }
  if (t.kind === "user_message") return str(t.text) && t.text.trim().length > 0;
  if (t.kind === "external_event") return str(t.text);
  return str(t.proposalTitle, 100) && str(t.optionLabel, 100) && str(t.result) && (t.ok === undefined || typeof t.ok === "boolean");
}

/** The widget's view of the open screen. Optional and never refused: anything malformed is dropped. */
function parseView(v: any): View | undefined {
  if (!v || typeof v !== "object") return undefined;
  const view: View = {};
  if (typeof v.page === "string" && v.page.trim()) view.page = v.page.slice(0, 100);
  // Query strings can carry search words (names, phone numbers); only the address itself is kept.
  if (typeof v.path === "string") view.path = v.path.replace(/\?[^#]*/g, "").slice(0, 200);
  return view.page || view.path ? view : undefined;
}

/** Opens the caller's event stream on their tenant's hub. */
async function toHub(req: Request, env: Env): Promise<Response> {
  const caller = await authenticate(req, env);
  if (caller instanceof Response) return caller;
  const { app_id, tenant_id, role } = caller.passport;
  // Events without user_ids go to admins only (design 6.6); the app's manifest names the admin roles.
  let admin = false;
  try {
    admin = (await cachedManifest(env, new AppClient(caller.app, caller.token), caller.passport)).admin_roles.includes(role);
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
  }
  const stub = env.TENANT_HUB.get(env.TENANT_HUB.idFromName(hubName(app_id, tenant_id)));
  return stub.fetch("https://hub/v1/stream", {
    headers: { [CALLER_HEADER]: encodeURIComponent(JSON.stringify(caller)), [ADMIN_HEADER]: admin ? "1" : "0" },
  });
}

/** Body of POST /v1/events (design 6.6). */
function parseEvent(body: string, appId: string): { tenant_id: string; text: string; user_ids?: string[] } | null {
  let e: any;
  try {
    e = JSON.parse(body);
  } catch {
    return null;
  }
  if (e?.app_id !== appId || !str(e.tenant_id, 200) || !e.tenant_id || !str(e.text, 500) || !e.text.trim()) return null;
  if (e.user_ids !== undefined && !(Array.isArray(e.user_ids) && e.user_ids.length <= 500 && e.user_ids.every((u: unknown) => str(u, 200)))) return null;
  return { tenant_id: e.tenant_id, text: e.text, ...(e.user_ids ? { user_ids: e.user_ids } : {}) };
}

/** Hands an authenticated request to the caller's own room. */
async function toRoom(req: Request, env: Env, path: string, body?: string): Promise<Response> {
  const caller = await authenticate(req, env);
  if (caller instanceof Response) return caller;
  const { app_id, tenant_id, user_id } = caller.passport;
  const stub = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName(app_id, tenant_id, user_id)));
  return stub.fetch(`https://room${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { [CALLER_HEADER]: encodeURIComponent(JSON.stringify(caller)), "Content-Type": "application/json" },
    body,
  });
}

async function readJson(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/v1/health") return json({ ok: true });

  if (req.method === "POST" && url.pathname === "/v1/turn") {
    const body = await readJson(req);
    if (!validTrigger(body?.trigger)) return json({ error: "bad_request" }, 400);
    return toRoom(req, env, "/v1/turn", JSON.stringify({ trigger: body.trigger, view: parseView(body.view) }));
  }
  if (req.method === "POST" && url.pathname === "/v1/choose") {
    const body = await readJson(req);
    if (!str(body?.proposalId, 20) || !str(body?.optionId, 20)) return json({ error: "bad_request" }, 400);
    return toRoom(req, env, "/v1/choose", JSON.stringify({ proposalId: body.proposalId, optionId: body.optionId }));
  }
  if (req.method === "POST" && url.pathname === "/v1/defer") {
    // 「後で」「断る」: Mimo's own state only, never the app's data.
    const body = await readJson(req);
    if (!str(body?.proposalId, 20) || (body?.how !== "later" && body?.how !== "decline")) return json({ error: "bad_request" }, 400);
    return toRoom(req, env, "/v1/defer", JSON.stringify({ proposalId: body.proposalId, how: body.how }));
  }
  if (req.method === "POST" && url.pathname === "/v1/run/commit") {
    // The last press of a run: the room allows it once.
    const body = await readJson(req);
    if (!str(body?.run_id, 40) || !body.run_id) return json({ error: "bad_request" }, 400);
    return toRoom(req, env, "/v1/run/commit", JSON.stringify({ run_id: body.run_id }));
  }
  if (req.method === "POST" && url.pathname === "/v1/run/end") {
    // Only how it ended and at which step: nothing from the screen.
    const body = await readJson(req);
    const step = body?.step;
    if (!str(body?.run_id, 40) || !body.run_id || !RUN_OUTCOMES.has(body.outcome) || !Number.isInteger(step) || step < 0 || step > 49) return json({ error: "bad_request" }, 400);
    return toRoom(req, env, "/v1/run/end", JSON.stringify({ run_id: body.run_id, outcome: body.outcome, step }));
  }
  if (req.method === "GET" && url.pathname === "/v1/state") return toRoom(req, env, "/v1/state");
  if (req.method === "GET" && url.pathname === "/v1/stream") return toHub(req, env);
  if (req.method === "POST" && url.pathname === "/v1/guide-miss") {
    const caller = await authenticate(req, env);
    if (caller instanceof Response) return caller;
    // Only the guide and the step: nothing from the screen.
    const body = await readJson(req);
    const step = body?.step;
    if (!str(body?.guide_id, 100) || !body.guide_id || !Number.isInteger(step) || step < 0 || step > 49) return json({ error: "bad_request" }, 400);
    const r = await recordMiss(env, caller.passport, body.guide_id, step, Date.now());
    if (r === "unknown") return json({ error: "not_found" }, 404);
    if (r === "bad_step") return json({ error: "bad_request" }, 400);
    return json({ ok: true }, 202);
  }
  if (req.method === "POST" && url.pathname === "/v1/events") {
    const signed = await verifyAppRequest(req, env);
    if (!signed) return json({ error: "signature_invalid" }, 401);
    const e = parseEvent(signed.body, signed.app_id);
    if (!e) return json({ error: "bad_request" }, 400);
    const stub = env.TENANT_HUB.get(env.TENANT_HUB.idFromName(hubName(signed.app_id, e.tenant_id)));
    const r = await stub.fetch("https://hub/deliver", { method: "POST", body: JSON.stringify({ text: redact(e.text), user_ids: e.user_ids }) });
    return json(await r.json(), 202);
  }

  const admin = await handleAdmin(req, env, Date.now());
  if (admin) return admin;

  const accounts = await handleAccounts(req, env, Date.now());
  if (accounts) return accounts;
  return json({ error: "not_found" }, 404);
}

/** CORS for the browser widget: only origins of registered apps. */
async function withCors(req: Request, env: Env, handle: () => Promise<Response>): Promise<Response> {
  const origin = req.headers.get("Origin");
  const allowed = origin !== null && (await isRegisteredOrigin(env, origin));
  if (req.method === "OPTIONS") {
    if (!allowed) return new Response(null, { status: 204 });
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "600",
        Vary: "Origin",
      },
    });
  }
  const res = await handle();
  if (!allowed) return res;
  const out = new Response(res.body, res);
  out.headers.set("Access-Control-Allow-Origin", origin);
  out.headers.append("Vary", "Origin");
  return out;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return withCors(req, env, () => route(req, env));
  },
  /** Daily: proposal logs, guide misses and run logs older than 30 days go, wishes after 180. (Rooms clear themselves by alarm.) */
  async scheduled(_c: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    await env.DB.prepare("DELETE FROM proposal_log WHERE at < ?").bind(Date.now() - RETENTION_MS).run();
    await purgeMisses(env, Date.now());
    await purgeRuns(env, Date.now());
    await purgeRequests(env, Date.now());
  },
} satisfies ExportedHandler<Env>;
