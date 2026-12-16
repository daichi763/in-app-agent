// The provider and model per trigger, as chosen on the admin screen (one row for the whole service).
import type { Env, Trigger } from "./contract";
import { modelInfo, PRESETS, type Provider, type Routes } from "./models";

export type AiSettings = { provider: Provider; routes: Routes; updated_at?: number };

const PROVIDERS: Provider[] = ["anthropic", "openai"];
export const TRIGGER_KINDS: Trigger["kind"][] = ["login", "user_message", "external_event", "action_result"];

/** The saved choice, or the Worker's MODEL_ROUTES (filled in from the Anthropic preset) before anything is saved. */
export async function loadAiSettings(env: Env): Promise<AiSettings> {
  const row = await env.DB.prepare("SELECT provider, routes, updated_at FROM ai_settings WHERE id = 1").first<{ provider: string; routes: string; updated_at: number }>();
  if (row) {
    const s = parseAiSettings({ provider: row.provider, routes: JSON.parse(row.routes) });
    if (!("error" in s)) return { ...s, updated_at: row.updated_at };
    console.error("[ai-settings] saved row is invalid:", s.error);
  }
  let fromEnv: Partial<Routes> = {};
  try {
    fromEnv = JSON.parse(env.MODEL_ROUTES) ?? {};
  } catch {}
  const routes = { ...PRESETS.anthropic, ...fromEnv } as Routes;
  return { provider: modelInfo(routes.login)?.provider ?? "anthropic", routes };
}

/** Checks a choice from the admin screen: a known provider, and one of its listed models for every trigger. */
export function parseAiSettings(body: unknown): AiSettings | { error: string } {
  const b = body as { provider?: unknown; routes?: Record<string, unknown> } | null;
  if (!b || !PROVIDERS.includes(b.provider as Provider)) return { error: "provider" };
  const provider = b.provider as Provider;
  const routes = {} as Routes;
  for (const k of TRIGGER_KINDS) {
    const id = b.routes?.[k];
    const m = typeof id === "string" ? modelInfo(id) : undefined;
    if (!m || m.id !== id || m.provider !== provider) return { error: `routes.${k}` };
    routes[k] = m.id;
  }
  return { provider, routes };
}

export async function saveAiSettings(env: Env, s: AiSettings, at: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO ai_settings (id, provider, routes, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET provider = excluded.provider, routes = excluded.routes, updated_at = excluded.updated_at`,
  )
    .bind(s.provider, JSON.stringify(s.routes), at)
    .run();
}
