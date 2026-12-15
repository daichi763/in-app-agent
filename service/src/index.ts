import type { Env } from "./contract";

export { MimoSession } from "./session";
export { TenantHub } from "./hub";

export const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname === "/v1/health") return json({ ok: true });
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return route(req, env);
  },
  async scheduled(_c: ScheduledController, _env: Env): Promise<void> {},
} satisfies ExportedHandler<Env>;
