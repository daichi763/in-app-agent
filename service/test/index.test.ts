import { SELF, env } from "cloudflare:test";
import { expect, it } from "vitest";

it("health", async () => {
  const r = await SELF.fetch("https://mimo.test/v1/health");
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true });
});

it("unknown paths are 404", async () => {
  const r = await SELF.fetch("https://mimo.test/v1/nope");
  expect(r.status).toBe(404);
  expect(await r.json()).toEqual({ error: "not_found" });
});

it("migrations applied", async () => {
  const t = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  expect(t.results.map((x: any) => x.name)).toEqual(
    expect.arrayContaining(["apps", "tenant_budgets", "usage_ledger", "proposal_log", "budget_alerts"]),
  );
});
