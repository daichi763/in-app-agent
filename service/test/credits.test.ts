import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { accountHistory, accountStatus, addEntry, claimCreditAlert, listAccounts, saveServiceSettings, updateAccount } from "../src/credits";

const DEC = Date.UTC(2026, 11, 15, 3); // 2026-12-15 12:00 JST
// Storage is shared by the tests of this file: each test uses its own tenants, and a test
// that saves service settings uses an app of its own.

/** One model call that cost `credits`. */
const use = (tenant: string, credits: number, at = DEC, app = "shiftnote") =>
  env.DB.prepare(
    "INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen, credits) VALUES (?, ?, ?, 'u0', 'login', 'm', 0, 0, 0, 0, ?, ?)",
  ).bind(at, app, tenant, credits / 2, credits).run();

/** Credits bought (written straight into the ledger). */
const entry = (tenant: string, credits: number, ref: string, at = DEC, app = "shiftnote") =>
  env.DB.prepare("INSERT INTO credit_entries (at, app_id, tenant_id, kind, credits, ref_id, actor) VALUES (?, ?, ?, 'purchase', ?, ?, 'service')")
    .bind(at, app, tenant, credits, ref)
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
  await use("t5", 1500, DEC, "late");
  await entry("t5", 1000, "p1", DEC, "late");
  await accountStatus(env, "late", "t5", DEC); // opens December with 1000
  await env.DB.prepare("INSERT INTO credit_settings VALUES ('late', 3000, 5000, 20000, 2, 0)").run();
  expect(await accountStatus(env, "late", "t5", Date.UTC(2027, 1, 3))).toMatchObject({ allowance: 3000, purchased: 500 }); // December used 500 of the purchase
});

it("months before the account was created are not counted", async () => {
  await use("t6", 5000, Date.UTC(2026, 10, 10)); // November
  expect(await accountStatus(env, "shiftnote", "t6", DEC)).toMatchObject({ used: 0, purchased: 0, state: "ok" });
});

it("another app's usage of the same tenant id does not count", async () => {
  await use("t7", 2000, DEC, "other");
  expect(await accountStatus(env, "shiftnote", "t7", DEC)).toMatchObject({ used: 0, state: "ok" });
});

// ---------- entries, changes, history, list, alerts ----------

it("purchase with the same ref_id twice adds once, also when sent together", async () => {
  const p = { kind: "purchase", credits: 500, ref_id: "pay_1", actor: "service" } as const;
  const [a, b] = await Promise.all([addEntry(env, "shiftnote", "e1", p, DEC), addEntry(env, "shiftnote", "e1", p, DEC)]);
  expect([a, b].filter((r) => "replayed" in r && r.replayed)).toHaveLength(1);
  const again = await addEntry(env, "shiftnote", "e1", p, DEC);
  expect(again).toMatchObject({ replayed: true, status: { purchased: 500 } });
  expect(await addEntry(env, "shiftnote", "e1", { ...p, credits: 600 }, DEC)).toEqual({ error: "ref_conflict" });
});

it("refunds only what is unused and only up to the purchase", async () => {
  await addEntry(env, "shiftnote", "e2", { kind: "purchase", credits: 500, ref_id: "pay_1", actor: "service" }, DEC);
  await addEntry(env, "shiftnote", "e2", { kind: "grant", credits: 1000, ref_id: "g1", note: "おわび", actor: "operator" }, DEC);
  expect(await addEntry(env, "shiftnote", "e2", { kind: "refund", credits: 100, ref_id: "r0", refund_of: "nope", actor: "service" }, DEC)).toEqual({ error: "unknown_purchase" });
  expect(await addEntry(env, "shiftnote", "e2", { kind: "refund", credits: 100, ref_id: "r0", refund_of: "g1", actor: "service" }, DEC)).toEqual({ error: "unknown_purchase" });
  expect(await addEntry(env, "shiftnote", "e2", { kind: "refund", credits: 300, ref_id: "r1", refund_of: "pay_1", actor: "service" }, DEC)).toMatchObject({ entry: { credits: -300 }, status: { purchased: 1200 } });
  expect(await addEntry(env, "shiftnote", "e2", { kind: "refund", credits: 201, ref_id: "r2", refund_of: "pay_1", actor: "service" }, DEC)).toEqual({ error: "over_refund" });
  // Unused only: with the balance spent, even a refund within the purchase is refused.
  await use("e2b", 1000);
  await addEntry(env, "shiftnote", "e2b", { kind: "purchase", credits: 100, ref_id: "pay_2", actor: "service" }, DEC);
  await use("e2b", 60);
  expect(await addEntry(env, "shiftnote", "e2b", { kind: "refund", credits: 50, ref_id: "r3", refund_of: "pay_2", actor: "service" }, DEC)).toEqual({ error: "over_refund" });
  expect(await addEntry(env, "shiftnote", "e2b", { kind: "refund", credits: 40, ref_id: "r3", refund_of: "pay_2", actor: "service" }, DEC)).toMatchObject({ status: { purchased: 0 } });
});

it("a purchase first fills a negative balance", async () => {
  await use("e3", 1050); // allowance 1000, 50 over with nothing bought
  expect((await accountStatus(env, "shiftnote", "e3", DEC)).purchased).toBe(-50);
  const r = await addEntry(env, "shiftnote", "e3", { kind: "purchase", credits: 100, ref_id: "p", actor: "service" }, DEC);
  expect("status" in r && r.status).toMatchObject({ purchased: 50, state: "on_purchase" });
});

it("cap below used stops at once; cap over the ceiling is refused with the ceiling", async () => {
  await use("e4", 300);
  expect(await updateAccount(env, "shiftnote", "e4", { cap: 200 }, DEC)).toMatchObject({ cap: 200, state: "stopped_cap" });
  expect(await updateAccount(env, "shiftnote", "e4", { cap: 20001 }, DEC)).toEqual({ error: "over_cap_max", cap_max: 20000 });
  expect(await updateAccount(env, "shiftnote", "e4", { cap: null }, DEC)).toMatchObject({ cap: 5000, state: "ok" });
  // A higher ceiling for this account lets the cap go higher.
  expect(await updateAccount(env, "shiftnote", "e4", { cap_max: 50000, cap: 40000 }, DEC)).toMatchObject({ cap: 40000, cap_max: 50000 });
});

it("sets and clears the name", async () => {
  expect(await updateAccount(env, "shiftnote", "e9", { name: "テスト商事" }, DEC)).toMatchObject({ name: "テスト商事" });
  expect(await updateAccount(env, "shiftnote", "e9", { name: null }, DEC)).toMatchObject({ name: null });
});

it("changing the allowance changes this month only", async () => {
  await use("e5", 800);
  await accountStatus(env, "shiftnote", "e5", DEC);
  await updateAccount(env, "shiftnote", "e5", { allowance: 500 }, Date.UTC(2027, 0, 5));
  expect((await accountHistory(env, "shiftnote", "e5", Date.UTC(2027, 0, 5))).months).toEqual([
    expect.objectContaining({ month: "2027-01", allowance: 500, closed: false }),
    expect.objectContaining({ month: "2026-12", allowance: 1000, used: 800, from_purchase: 0, closed: true }),
  ]);
});

it("history lists entries newest first", async () => {
  await addEntry(env, "shiftnote", "e10", { kind: "purchase", credits: 100, ref_id: "a", actor: "service" }, DEC);
  await addEntry(env, "shiftnote", "e10", { kind: "adjust", credits: -30, ref_id: "b", note: "訂正", actor: "operator" }, DEC + 1000);
  const h = await accountHistory(env, "shiftnote", "e10", DEC + 2000);
  expect(h.entries.map((e) => [e.kind, e.credits, e.note])).toEqual([["adjust", -30, "訂正"], ["purchase", 100, null]]);
});

it("service settings move this month's allowance for accounts without their own", async () => {
  await accountStatus(env, "svc", "e6", DEC);
  await updateAccount(env, "svc", "e7", { allowance: 50 }, DEC);
  await saveServiceSettings(env, "svc", { allowance: 2000, cap: 6000, cap_max: 30000, multiplier: 2.5 }, DEC);
  expect(await accountStatus(env, "svc", "e6", DEC)).toMatchObject({ allowance: 2000, cap: 6000, cap_max: 30000 });
  expect((await accountStatus(env, "svc", "e7", DEC)).allowance).toBe(50);
  // The list sees the saved settings too.
  expect(await listAccounts(env, "svc", DEC)).toEqual([await accountStatus(env, "svc", "e6", DEC), await accountStatus(env, "svc", "e7", DEC)]);
});

it("lists every account of an app with the same numbers as accountStatus", async () => {
  await use("l1", 1500);
  await addEntry(env, "shiftnote", "l1", { kind: "purchase", credits: 800, ref_id: "p", actor: "service" }, DEC);
  await accountStatus(env, "shiftnote", "l1", DEC);
  await use("l1", 200, Date.UTC(2027, 0, 3));
  await updateAccount(env, "shiftnote", "l2", { cap: 100, name: "二社目" }, DEC);
  await use("l2", 100);
  await use("l3", 10, DEC, "other");
  await accountStatus(env, "other", "l3", DEC);
  const at = Date.UTC(2027, 0, 5);
  const list = await listAccounts(env, "shiftnote", at);
  expect(list.every((s) => s.app_id === "shiftnote")).toBe(true);
  expect(list.map((s) => s.tenant_id)).toEqual(expect.arrayContaining(["l1", "l2"]));
  for (const s of list) expect(s).toEqual(await accountStatus(env, "shiftnote", s.tenant_id, at));
  expect((await listAccounts(env, null, at)).some((s) => s.app_id === "other")).toBe(true);
});

it("claims each alert once a month, the heaviest first", async () => {
  await use("e8", 850);
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e8", DEC), DEC)).toBe("allowance_80");
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e8", DEC), DEC)).toBeNull();
  await use("e8", 200);
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e8", DEC), DEC)).toBe("no_credits");
  // A new month starts over.
  await use("e8", 900, Date.UTC(2027, 0, 5));
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e8", Date.UTC(2027, 0, 5)), Date.UTC(2027, 0, 5))).toBe("allowance_80");
});

it("on purchased credits after the allowance, then the cap", async () => {
  await addEntry(env, "shiftnote", "e11", { kind: "purchase", credits: 9000, ref_id: "p", actor: "service" }, DEC);
  await use("e11", 1000);
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e11", DEC), DEC)).toBe("allowance_100");
  await use("e11", 3000);
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e11", DEC), DEC)).toBe("cap_80");
  await use("e11", 1000);
  expect(await claimCreditAlert(env, await accountStatus(env, "shiftnote", "e11", DEC), DEC)).toBe("cap_100");
});

it("the cap never goes over the ceiling, also after the service settings change", async () => {
  await saveServiceSettings(env, "clamp", { allowance: 1000, cap: 2000, cap_max: 20000, multiplier: 2 }, DEC);
  expect(await updateAccount(env, "clamp", "own-cap", { cap: 15000 }, DEC)).toMatchObject({ cap: 15000 });
  expect(await updateAccount(env, "clamp", "own-ceiling", { cap_max: 3000 }, DEC)).toMatchObject({ cap: 2000, cap_max: 3000 });
  await saveServiceSettings(env, "clamp", { allowance: 1000, cap: 6000, cap_max: 10000, multiplier: 2 }, DEC);
  expect(await accountStatus(env, "clamp", "own-cap", DEC)).toMatchObject({ cap: 10000, cap_max: 10000 });
  expect(await accountStatus(env, "clamp", "own-ceiling", DEC)).toMatchObject({ cap: 3000, cap_max: 3000 });
  const list = await listAccounts(env, "clamp", DEC);
  expect(list.map((s) => [s.tenant_id, s.cap])).toEqual([["own-cap", 10000], ["own-ceiling", 3000]]);
});
