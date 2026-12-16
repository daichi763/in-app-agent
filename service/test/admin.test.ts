import { SELF, env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { handleAdmin } from "../src/admin";
import { PRESETS } from "../src/models";

const TOKEN = "test-admin-token";
const call = (method: string, body?: unknown, token: string | null = TOKEN) =>
  SELF.fetch("https://mimo.test/v1/admin/ai", {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM ai_settings").run();
  await env.DB.prepare("DELETE FROM usage_ledger WHERE app_id = 'admin-test'").run();
});

it("needs the admin token", async () => {
  expect((await call("GET", undefined, null)).status).toBe(401);
  expect((await call("GET", undefined, "wrong")).status).toBe(401);
  expect((await call("GET", undefined, TOKEN + "x")).status).toBe(401);
});

it("is off when no admin token is set", async () => {
  const r = await handleAdmin(new Request("https://mimo.test/v1/admin/ai", { headers: { Authorization: "Bearer " } }), { ...env, ADMIN_TOKEN: undefined }, Date.now());
  expect(r?.status).toBe(404);
});

it("shows the choice, the models with prices, which keys are set and this month's spend per model", async () => {
  const at = Date.now();
  await env.DB.prepare("INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen) VALUES (?, 'admin-test', 't', 'u', 'login', 'gpt-6.1-terra', 0, 0, 0, 0, 1.5), (?, 'admin-test', 't', 'u', 'login', 'gpt-6.1-terra', 0, 0, 0, 0, 2.5)")
    .bind(at, at).run();
  const r = await (await call("GET")).json<any>();
  expect(r.settings).toEqual({ provider: "anthropic", routes: PRESETS.anthropic });
  expect(r.models.find((m: any) => m.id === "gpt-6.1-terra")).toEqual({ id: "gpt-6.1-terra", provider: "openai", label: "GPT-6.1 Terra", short: false, input: 1, output: 5 });
  expect(r.presets).toEqual(PRESETS);
  expect(r.keys).toEqual({ anthropic: false, openai: false });
  expect(r.usage).toContainEqual({ model: "gpt-6.1-terra", calls: 2, yen: 4 });
  // The keys themselves never leave the service.
  expect(JSON.stringify(r)).not.toContain(TOKEN);
});

it("saves a valid choice and refuses a mixed one", async () => {
  const bad = await call("PUT", { provider: "openai", routes: { ...PRESETS.openai, login: "claude-sonnet-5-5" } });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toEqual({ error: "routes.login" });
  const ok = await call("PUT", { provider: "openai", routes: PRESETS.openai });
  expect(ok.status).toBe(200);
  expect((await ok.json<any>()).settings).toMatchObject({ provider: "openai", routes: PRESETS.openai });
  expect((await (await call("GET")).json<any>()).settings.provider).toBe("openai");
});
