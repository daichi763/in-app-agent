// The service operator's admin API (/v1/admin/*), used by the page at /admin/.
// It is on only when ADMIN_TOKEN is set, and every call needs that token.
import { loadAiSettings, parseAiSettings, saveAiSettings } from "./ai-settings";
import { sameBytes } from "./auth";
import { monthRange } from "./budget";
import type { Env } from "./contract";
import { GUIDE_LIMITS, adminGuideDetail, adminGuideList, adminGuideUpdate, type GuidePatch } from "./guides";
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
    } else if (req.method !== "GET") {
      return json({ error: "not_found" }, 404);
    }
    const d = await adminGuideDetail(env, app, id, now);
    return d ? json(d) : json({ error: "not_found" }, 404);
  }
  return json({ error: "not_found" }, 404);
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
  if (!Object.keys(out).length) return { error: "変える項目がありません。" };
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
