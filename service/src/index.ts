import { AuthError, appSecret, verifySignedRequest } from "./auth";
import { getApp, isRegisteredOrigin } from "./apps";
import { parseBudgetBody, setBudget } from "./budget";
import type { Env } from "./contract";

export { MimoSession } from "./session";
export { TenantHub } from "./hub";

export const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** App-to-service call: X-Mimo-App names the app, its key signs the body. */
async function verifyAppRequest(req: Request, env: Env): Promise<{ app_id: string; body: string } | null> {
  const appId = req.headers.get("X-Mimo-App") ?? "";
  const app = await getApp(env, appId);
  const secret = app && appSecret(env, app.secret_name);
  if (!secret) return null;
  try {
    return { app_id: appId, body: await verifySignedRequest(req, secret) };
  } catch (e) {
    if (e instanceof AuthError) return null;
    throw e;
  }
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/v1/health") return json({ ok: true });

  const budgetPath = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/budget$/);
  if (req.method === "PUT" && budgetPath) {
    const appId = await verifyAppRequest(req, env);
    if (!appId) return json({ error: "signature_invalid" }, 401);
    const yen = parseBudgetBody(appId.body);
    if (yen === null) return json({ error: "bad_request" }, 400);
    await setBudget(env, appId.app_id, decodeURIComponent(budgetPath[1]), yen);
    return json({ ok: true });
  }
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
  async scheduled(_c: ScheduledController, _env: Env): Promise<void> {},
} satisfies ExportedHandler<Env>;
