// The service operator's admin API (/v1/admin/*), used by the page at /admin/.
// It is on only when ADMIN_TOKEN is set, and every call needs that token.
import { loadAiSettings, parseAiSettings, saveAiSettings } from "./ai-settings";
import { sameBytes } from "./auth";
import { monthRange } from "./budget";
import type { Env } from "./contract";
import { MODELS, PRESETS } from "./models";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const enc = new TextEncoder();

/** Answers /v1/admin/* requests; null for any other path. */
export async function handleAdmin(req: Request, env: Env, now: number): Promise<Response | null> {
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
  return json({ error: "not_found" }, 404);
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
