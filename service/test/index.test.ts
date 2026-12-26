import { SELF, env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { signPassport } from "../src/auth";
import worker from "../src/index";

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
    expect.arrayContaining(["apps", "usage_ledger", "proposal_log", "credit_settings", "accounts", "account_months", "credit_entries", "credit_alerts"]),
  );
  // The old yen budget tables stay for one release: the running version still reads them while the new one is deployed,
  // and a rollback stays possible. They are dropped later (later/drop_budgets.sql).
  expect(t.results.map((x: any) => x.name)).toEqual(expect.arrayContaining(["tenant_budgets", "budget_alerts"]));
});

const miss = async (body: unknown, token?: string) =>
  SELF.fetch("https://mimo.test/v1/guide-miss", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
const missToken = () => signPassport({ app_id: "shiftnote", tenant_id: "tm", user_id: "u5", name: "森", role: "manager", exp: Math.floor(Date.now() / 1000) + 600 }, "test-shiftnote-secret");

beforeEach(async () => {
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name) VALUES ('shiftnote', 'http://app.test', 'http://localhost:5173', 'APP_SECRET_SHIFTNOTE')").run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, verified_version, status_at, updated_at)
     VALUES ('shiftnote', 'g1', '題名', '[]', '[{"page":"reports","target":"reports.remind","say":"x","advance":"click"},{"page":"reports","target":"reports.remind","say":"y","advance":"next"}]', '["reports"]', NULL, 'approved', 'v1', 0, 0)`,
  ).run();
  await env.DB.prepare("DELETE FROM guide_misses").run();
});

it("guide-miss needs a passport and a well-formed body, and records only the guide, step and who", async () => {
  expect((await miss({ guide_id: "g1", step: 0 })).status).toBe(401);
  const tok = await missToken();
  for (const bad of [{}, { guide_id: "", step: 0 }, { guide_id: "x".repeat(101), step: 0 }, { guide_id: "g1", step: -1 }, { guide_id: "g1", step: 50 }, { guide_id: "g1", step: 1.5 }, { guide_id: 3, step: 0 }]) {
    expect((await miss(bad, tok)).status).toBe(400);
  }
  expect((await miss({ guide_id: "nope", step: 0 }, tok)).status).toBe(404);
  expect((await miss({ guide_id: "g1", step: 2 }, tok)).status).toBe(400); // the guide has 2 steps
  const ok = await miss({ guide_id: "g1", step: 1, text: "画面の文" }, tok);
  expect(ok.status).toBe(202);
  expect(await ok.json()).toEqual({ ok: true });
  const rows = await env.DB.prepare("SELECT * FROM guide_misses").all<any>();
  expect(rows.results).toHaveLength(1);
  const { id, at, ...rest } = rows.results[0];
  expect(rest).toEqual({ app_id: "shiftnote", guide_id: "g1", step: 1, tenant_id: "tm", user_id: "u5" });
  expect(at).toBeGreaterThan(0);
});

it("the daily clean-up drops misses older than 30 days", async () => {
  const day = 24 * 60 * 60_000;
  await env.DB.prepare("INSERT INTO guide_misses (app_id, guide_id, step, tenant_id, user_id, at) VALUES ('shiftnote', 'g1', 0, 't', 'u', ?), ('shiftnote', 'g1', 0, 't', 'u', ?)")
    .bind(Date.now() - 31 * day, Date.now() - 29 * day).run();
  await worker.scheduled({ cron: "17 3 * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, {} as ExecutionContext);
  const left = await env.DB.prepare("SELECT at FROM guide_misses").all<any>();
  expect(left.results).toHaveLength(1);
  expect(left.results[0].at).toBeGreaterThan(Date.now() - 30 * day);
});

it("run/commit and run/end need a passport and a well-formed body", async () => {
  const run = async (path: string, body: unknown, token?: string) =>
    (await SELF.fetch(`https://mimo.test/v1/run/${path}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } })).status;
  const tok = await missToken();
  const ok = { run_id: "x", outcome: "finished", step: 0 };
  expect(await run("commit", { run_id: "x" })).toBe(401);
  expect(await run("end", ok)).toBe(401);
  for (const run_id of [undefined, "", 3, "x".repeat(41)]) {
    expect(await run("commit", { run_id }, tok)).toBe(400);
    expect(await run("end", { ...ok, run_id }, tok)).toBe(400);
  }
  for (const bad of [{ outcome: "done" }, { outcome: undefined }, { step: -1 }, { step: 50 }, { step: 1.5 }, { step: "1" }, { step: undefined }]) {
    expect(await run("end", { ...ok, ...bad }, tok), JSON.stringify(bad)).toBe(400);
  }
  expect(await run("commit", { run_id: "x" }, tok)).toBe(409); // well-formed, but nobody's run
  for (const outcome of ["finished", "stopped_by_user", "mismatch", "handed_over"]) expect(await run("end", { ...ok, outcome }, tok)).toBe(202);
});
