import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { loadAiSettings, parseAiSettings, saveAiSettings } from "../src/ai-settings";
import { PRESETS } from "../src/models";

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM ai_settings").run();
});

it("uses the env's model routes until the admin saves a choice", async () => {
  expect(await loadAiSettings(env)).toEqual({ provider: "anthropic", routes: PRESETS.anthropic });
});

it("saves and loads the provider and its models", async () => {
  await saveAiSettings(env, { provider: "openai", routes: PRESETS.openai }, 1000);
  expect(await loadAiSettings(env)).toEqual({ provider: "openai", routes: PRESETS.openai, updated_at: 1000 });
  await saveAiSettings(env, { provider: "anthropic", routes: PRESETS.anthropic }, 2000);
  expect(await loadAiSettings(env)).toMatchObject({ provider: "anthropic", updated_at: 2000 });
});

it("accepts only listed models of the chosen provider, for every trigger", () => {
  expect(parseAiSettings({ provider: "openai", routes: PRESETS.openai })).toEqual({ provider: "openai", routes: PRESETS.openai });
  expect(parseAiSettings({ provider: "openai", routes: { ...PRESETS.openai, user_message: "gpt-6.2-sol" } })).toMatchObject({ routes: { user_message: "gpt-6.2-sol" } });
  expect(parseAiSettings({ provider: "google", routes: PRESETS.openai })).toEqual({ error: "provider" });
  expect(parseAiSettings({ provider: "openai", routes: PRESETS.anthropic })).toEqual({ error: "routes.login" });
  expect(parseAiSettings({ provider: "openai", routes: { ...PRESETS.openai, action_result: "gpt-4o" } })).toEqual({ error: "routes.action_result" });
  const { external_event: _, ...missing } = PRESETS.openai;
  expect(parseAiSettings({ provider: "openai", routes: missing })).toEqual({ error: "routes.external_event" });
  expect(parseAiSettings(null)).toEqual({ error: "provider" });
});
