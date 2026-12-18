import { SELF, env } from "cloudflare:test";
import { expect, it } from "vitest";
import { signRequest } from "../src/auth";
import { budgetStatus, costYen, monthKey, recordUsage } from "../src/budget";

const DEC = Date.UTC(2026, 11, 15, 3); // 2026-12-15 12:00 JST
const spend = (tenant: string, yen: number, at = DEC) =>
  env.DB.prepare(
    "INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen) VALUES (?, 'shiftnote', ?, 'u0', 'login', 'm', 0, 0, 0, 0, ?)",
  ).bind(at, tenant, yen).run();

it("prices Sonnet 5.5", () => {
  expect(costYen("claude-sonnet-5-5", { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 500 }, 150)).toBeCloseTo(1.95, 5);
});

it("prices Haiku 5.5 on both tiers", () => {
  expect(costYen("claude-haiku-5-5", { input_tokens: 50_000, output_tokens: 1000 }, 150)).toBeCloseTo(((50_000 * 0.1 + 1000 * 0.5) / 1e6) * 150, 6);
  expect(costYen("claude-haiku-5-5", { input_tokens: 100_001, output_tokens: 1000 }, 150)).toBeCloseTo(((100_001 * 0.5 + 1000 * 2.5) / 1e6) * 150, 6);
  // cache reads count toward the 100K tier threshold
  expect(costYen("claude-haiku-5-5", { input_tokens: 1, cache_read_input_tokens: 100_000, output_tokens: 0 }, 150)).toBeCloseTo(((1 * 0.5 + 100_000 * 0.05) / 1e6) * 150, 6);
});

it("prices unknown models as Opus 5.5 and dated ids by family", () => {
  expect(costYen("mystery", { input_tokens: 1_000_000, output_tokens: 0 }, 100)).toBeCloseTo(400, 6);
  expect(costYen("claude-sonnet-5-5-20261201", { input_tokens: 1_000_000, output_tokens: 0 }, 100)).toBeCloseTo(200, 6);
});

it("prices the OpenAI models, with cache reads and writes, and doubles input past 272K", () => {
  const u = { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 500 };
  expect(costYen("gpt-6.1-terra", u, 150)).toBeCloseTo(((1000 * 1 + 2000 * 1.25 + 10000 * 0.05 + 500 * 5) / 1e6) * 150, 6);
  expect(costYen("gpt-6-luna", u, 150)).toBeCloseTo(((1000 * 0.1 + 2000 * 0.125 + 10000 * 0.01 + 500 * 0.5) / 1e6) * 150, 6);
  expect(costYen("gpt-6.2-sol", { input_tokens: 200_000, output_tokens: 0 }, 100)).toBeCloseTo(40, 6);
  // Over 272K input tokens: input and cache rates double, output is 1.5 times.
  expect(costYen("gpt-6-luna", { input_tokens: 272_001, output_tokens: 1000 }, 150)).toBeCloseTo(((272_001 * 0.2 + 1000 * 0.75) / 1e6) * 150, 6);
});

it("monthKey uses Japan time", () => {
  expect(monthKey(Date.UTC(2026, 10, 30, 15, 0))).toBe("2026-12"); // 12/1 00:00 JST
  expect(monthKey(Date.UTC(2026, 10, 30, 14, 59))).toBe("2026-11");
});

it("records usage and returns its cost", async () => {
  const yen = await recordUsage(env, { at: DEC, app_id: "shiftnote", tenant_id: "rec", user_id: "u0", trigger: "login", model: "claude-sonnet-5-5", usage: { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 500 } });
  expect(yen).toBeCloseTo(1.95, 5);
  const row = await env.DB.prepare("SELECT * FROM usage_ledger WHERE tenant_id='rec'").first<any>();
  expect(row).toMatchObject({ trigger: "login", model: "claude-sonnet-5-5", input_tokens: 1000, cache_write_tokens: 2000, cache_read_tokens: 10000, output_tokens: 500 });
  expect(row.credits).toBeCloseTo(3.9, 5);
});

it("blocks at the cap and alerts once per level", async () => {
  await spend("cap", 399);
  expect(await budgetStatus(env, "shiftnote", "cap", DEC)).toEqual({ used: 399, cap: 500, allowed: true, newAlert: null });
  await spend("cap", 1);
  expect((await budgetStatus(env, "shiftnote", "cap", DEC)).newAlert).toBe(80);
  expect((await budgetStatus(env, "shiftnote", "cap", DEC)).newAlert).toBeNull();
  await spend("cap", 100);
  expect(await budgetStatus(env, "shiftnote", "cap", DEC)).toEqual({ used: 500, cap: 500, allowed: false, newAlert: 100 });
  expect((await budgetStatus(env, "shiftnote", "cap", DEC)).newAlert).toBeNull();
});

it("uses the tenant budget when set and starts over next month", async () => {
  await env.DB.prepare("INSERT INTO tenant_budgets (app_id, tenant_id, budget_yen) VALUES ('shiftnote', 'big', 1000)").run();
  await spend("big", 600);
  expect(await budgetStatus(env, "shiftnote", "big", DEC)).toMatchObject({ used: 600, cap: 1000, allowed: true });
  expect(await budgetStatus(env, "shiftnote", "big", Date.UTC(2027, 0, 5))).toMatchObject({ used: 0, allowed: true });
});

it("budget PUT requires the app signature", async () => {
  await env.DB.prepare("INSERT INTO apps (app_id, base_url, origin, secret_name) VALUES ('shiftnote', 'http://app.test', 'http://app.test', 'APP_SECRET_SHIFTNOTE')").run();
  const body = JSON.stringify({ budget_yen: 2000 });
  const url = "https://mimo.test/v1/tenants/put1/budget";
  const unsigned = await SELF.fetch(url, { method: "PUT", body, headers: { "X-Mimo-App": "shiftnote" } });
  expect(unsigned.status).toBe(401);
  const ts = Math.floor(Date.now() / 1000);
  const sig = await signRequest("PUT", "/v1/tenants/put1/budget", body, "test-shiftnote-secret", ts);
  const ok = await SELF.fetch(url, { method: "PUT", body, headers: { "X-Mimo-App": "shiftnote", "X-Mimo-Timestamp": String(ts), "X-Mimo-Signature": sig } });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true });
  const row = await env.DB.prepare("SELECT budget_yen FROM tenant_budgets WHERE app_id='shiftnote' AND tenant_id='put1'").first<any>();
  expect(row.budget_yen).toBe(2000);
  const badBody = JSON.stringify({ budget_yen: -1 });
  const bad = await SELF.fetch(url, { method: "PUT", body: badBody, headers: { "X-Mimo-App": "shiftnote", "X-Mimo-Timestamp": String(ts), "X-Mimo-Signature": await signRequest("PUT", "/v1/tenants/put1/budget", badBody, "test-shiftnote-secret", ts) } });
  expect(bad.status).toBe(400);
  // a captured request cannot be replayed against another tenant's budget
  const replay = await SELF.fetch("https://mimo.test/v1/tenants/put2/budget", { method: "PUT", body, headers: { "X-Mimo-App": "shiftnote", "X-Mimo-Timestamp": String(ts), "X-Mimo-Signature": sig } });
  expect(replay.status).toBe(401);
});
