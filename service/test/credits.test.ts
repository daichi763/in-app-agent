import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { accountStatus } from "../src/credits";

const DEC = Date.UTC(2026, 11, 15, 3); // 2026-12-15 12:00 JST

/** One model call that cost `credits`. */
const use = (tenant: string, credits: number, at = DEC, app = "shiftnote") =>
  env.DB.prepare(
    "INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen, credits) VALUES (?, ?, ?, 'u0', 'login', 'm', 0, 0, 0, 0, ?, ?)",
  ).bind(at, app, tenant, credits / 2, credits).run();

/** Credits bought (written straight into the ledger). */
const entry = (tenant: string, credits: number, ref: string, at = DEC) =>
  env.DB.prepare("INSERT INTO credit_entries (at, app_id, tenant_id, kind, credits, ref_id, actor) VALUES (?, 'shiftnote', ?, 'purchase', ?, ?, 'service')")
    .bind(at, tenant, credits, ref)
    .run();

it("a new account gets the fallback settings", async () => {
  expect(await accountStatus(env, "shiftnote", "t1", DEC)).toMatchObject({ month: "2026-12", allowance: 1000, used: 0, purchased: 0, cap: 5000, cap_max: 20000, state: "ok" });
});

it("uses the allowance, then purchased credits, then stops", async () => {
  await use("t2", 999);
  expect((await accountStatus(env, "shiftnote", "t2", DEC)).state).toBe("ok");
  await use("t2", 1);
  expect((await accountStatus(env, "shiftnote", "t2", DEC)).state).toBe("stopped_no_credits");
  await entry("t2", 300, "p1");
  expect(await accountStatus(env, "shiftnote", "t2", DEC)).toMatchObject({ state: "on_purchase", purchased: 300 });
  await use("t2", 300);
  expect(await accountStatus(env, "shiftnote", "t2", DEC)).toMatchObject({ from_purchase: 300, purchased: 0, state: "stopped_no_credits" });
});

it("the cap stops even with credits left", async () => {
  await env.DB.prepare("INSERT INTO accounts (app_id, tenant_id, cap, created_month) VALUES ('shiftnote', 't3', 1200, '2026-12')").run();
  await entry("t3", 5000, "p1");
  await use("t3", 1200);
  expect(await accountStatus(env, "shiftnote", "t3", DEC)).toMatchObject({ state: "stopped_cap", purchased: 4800 });
});

it("the allowance starts over next month and purchased credits carry over", async () => {
  await entry("t4", 500, "p1");
  await use("t4", 1200);
  await accountStatus(env, "shiftnote", "t4", DEC);
  expect(await accountStatus(env, "shiftnote", "t4", Date.UTC(2027, 0, 10))).toMatchObject({ month: "2027-01", used: 0, purchased: 300, state: "ok" });
});

it("a month closed late keeps the allowance it had", async () => {
  await use("t5", 1500);
  await entry("t5", 1000, "p1");
  await accountStatus(env, "shiftnote", "t5", DEC); // opens December with 1000
  await env.DB.prepare("INSERT INTO credit_settings VALUES ('shiftnote', 3000, 5000, 20000, 2, 0)").run();
  expect(await accountStatus(env, "shiftnote", "t5", Date.UTC(2027, 1, 3))).toMatchObject({ allowance: 3000, purchased: 500 }); // December used 500 of the purchase
});

it("months before the account was created are not counted", async () => {
  await use("t6", 5000, Date.UTC(2026, 10, 10)); // November
  expect(await accountStatus(env, "shiftnote", "t6", DEC)).toMatchObject({ used: 0, purchased: 0, state: "ok" });
});

it("another app's usage of the same tenant id does not count", async () => {
  await use("t7", 2000, DEC, "other");
  expect(await accountStatus(env, "shiftnote", "t7", DEC)).toMatchObject({ used: 0, state: "ok" });
});
