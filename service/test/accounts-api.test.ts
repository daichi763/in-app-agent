import { SELF, env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { signRequest } from "../src/auth";

const SECRETS: Record<string, string> = { shiftnote: "test-shiftnote-secret", other: "test-other-secret" };

beforeAll(async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO apps (app_id, base_url, origin, secret_name) VALUES ('shiftnote', 'http://app.test', 'http://app.test', 'APP_SECRET_SHIFTNOTE')"),
    env.DB.prepare("INSERT OR IGNORE INTO apps (app_id, base_url, origin, secret_name) VALUES ('other', 'http://other.test', 'http://other.test', 'APP_SECRET_OTHER')"),
  ]);
});

/** A request signed by the app (the path, without the query, is signed). */
async function signed(method: string, path: string, body?: unknown, app = "shiftnote") {
  const text = body === undefined ? "" : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const sig = await signRequest(method, path.split("?")[0], text, SECRETS[app], ts);
  const res = await SELF.fetch(`https://mimo.test${path}`, {
    method,
    body: body === undefined ? undefined : text,
    headers: { "X-Mimo-App": app, "X-Mimo-Timestamp": String(ts), "X-Mimo-Signature": sig },
  });
  return { status: res.status, body: (await res.json()) as any };
}

it("needs the app signature", async () => {
  const r = await SELF.fetch("https://mimo.test/v1/accounts/acme", { headers: { "X-Mimo-App": "shiftnote" } });
  expect(r.status).toBe(401);
  expect(await r.json()).toEqual({ error: "signature_invalid" });
});

it("reads a new account with the fallback numbers", async () => {
  const r = await signed("GET", "/v1/accounts/new%20co");
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ tenant_id: "new co", allowance: 1000, used: 0, purchased: 0, cap: 5000, cap_max: 20000, state: "ok", name: null });
  expect(r.body.app_id).toBeUndefined();
});

it("purchase is idempotent by ref_id", async () => {
  const body = { kind: "purchase", credits: 500, ref_id: "pi_1" };
  const first = await signed("POST", "/v1/accounts/buy/credits", body);
  expect(first.status).toBe(201);
  expect(first.body).toMatchObject({ entry: { kind: "purchase", credits: 500, ref_id: "pi_1" }, account: { purchased: 500 } });
  const again = await signed("POST", "/v1/accounts/buy/credits", body);
  expect(again.status).toBe(200);
  expect(again.body).toMatchObject({ replayed: true, account: { purchased: 500 } });
  const other = await signed("POST", "/v1/accounts/buy/credits", { ...body, credits: 400 });
  expect(other).toEqual({ status: 409, body: { error: "ref_conflict" } });
});

it("refuses bad bodies and operator-only kinds", async () => {
  for (const body of [{ kind: "purchase", credits: 0, ref_id: "x" }, { kind: "purchase", credits: 1.5, ref_id: "x" }, { kind: "purchase", credits: 10, ref_id: "" }, { kind: "grant", credits: 10, ref_id: "x" }, { kind: "adjust", credits: 10, ref_id: "x" }, { kind: "refund", credits: 10, ref_id: "x" }]) {
    expect((await signed("POST", "/v1/accounts/bad/credits", body)).status).toBe(400);
  }
});

it("refund needs refund_of and stays within the purchase", async () => {
  await signed("POST", "/v1/accounts/ref/credits", { kind: "purchase", credits: 300, ref_id: "pi_9" });
  expect(await signed("POST", "/v1/accounts/ref/credits", { kind: "refund", credits: 100, ref_id: "re_1", refund_of: "nope" })).toEqual({ status: 404, body: { error: "unknown_purchase" } });
  const ok = await signed("POST", "/v1/accounts/ref/credits", { kind: "refund", credits: 100, ref_id: "re_1", refund_of: "pi_9" });
  expect(ok.status).toBe(201);
  expect(ok.body).toMatchObject({ entry: { kind: "refund", credits: -100, refund_of: "pi_9" }, account: { purchased: 200 } });
  expect(await signed("POST", "/v1/accounts/ref/credits", { kind: "refund", credits: 201, ref_id: "re_2", refund_of: "pi_9" })).toEqual({ status: 409, body: { error: "over_refund" } });
});

it("PATCH sets name, allowance and cap; cap over the ceiling is 400 with the ceiling; cap_max is refused", async () => {
  const r = await signed("PATCH", "/v1/accounts/pat", { name: "テスト商事", allowance: 3000, cap: 8000 });
  expect(r).toMatchObject({ status: 200, body: { name: "テスト商事", allowance: 3000, cap: 8000 } });
  expect(await signed("PATCH", "/v1/accounts/pat", { cap: 20001 })).toEqual({ status: 400, body: { error: "over_cap_max", cap_max: 20000 } });
  expect((await signed("PATCH", "/v1/accounts/pat", { cap_max: 50000 })).status).toBe(400);
  expect((await signed("PATCH", "/v1/accounts/pat", { allowance: -1 })).status).toBe(400);
  expect((await signed("PATCH", "/v1/accounts/pat", { name: "x".repeat(101) })).status).toBe(400);
  expect(await signed("PATCH", "/v1/accounts/pat", { allowance: null, cap: null })).toMatchObject({ status: 200, body: { allowance: 1000, cap: 5000 } });
});

it("history has this month and the entries", async () => {
  await signed("POST", "/v1/accounts/his/credits", { kind: "purchase", credits: 120, ref_id: "pi_h" });
  const r = await signed("GET", "/v1/accounts/his/history");
  expect(r.status).toBe(200);
  expect(r.body.months[0]).toMatchObject({ allowance: 1000, used: 0, closed: false });
  expect(r.body.entries).toEqual([expect.objectContaining({ kind: "purchase", credits: 120, ref_id: "pi_h" })]);
});

it("one app cannot see another app's account with the same tenant_id", async () => {
  await signed("POST", "/v1/accounts/acme/credits", { kind: "purchase", credits: 700, ref_id: "pi_a" });
  expect((await signed("GET", "/v1/accounts/acme", undefined, "other")).body).toMatchObject({ purchased: 0 });
  expect((await signed("GET", "/v1/accounts/acme/history", undefined, "other")).body.entries).toEqual([]);
  // The other app may use the same ref_id for its own company.
  expect((await signed("POST", "/v1/accounts/acme/credits", { kind: "purchase", credits: 5, ref_id: "pi_a" }, "other")).status).toBe(201);
  const list = await signed("GET", "/v1/accounts", undefined, "other");
  expect(list.body.accounts.map((a: any) => a.tenant_id)).toEqual(["acme"]);
  expect((await signed("GET", "/v1/accounts/acme")).body).toMatchObject({ purchased: 700 });
});

it("lists accounts in pages of 100", async () => {
  const stmts = Array.from({ length: 101 }, (_, i) =>
    env.DB.prepare("INSERT INTO accounts (app_id, tenant_id, created_month) VALUES ('shiftnote', ?, '2026-12')").bind(`pg${String(i).padStart(3, "0")}`),
  );
  await env.DB.batch(stmts);
  const total = (await env.DB.prepare("SELECT COUNT(*) AS c FROM accounts WHERE app_id = 'shiftnote'").first<{ c: number }>())!.c;
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r = await signed("GET", `/v1/accounts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    expect(r.status).toBe(200);
    expect(r.body.accounts.length).toBeLessThanOrEqual(100);
    seen.push(...r.body.accounts.map((a: any) => a.tenant_id));
    cursor = r.body.next;
    pages++;
  } while (cursor);
  expect(pages).toBe(Math.ceil(total / 100));
  expect(seen).toHaveLength(total);
  expect(new Set(seen).size).toBe(total);
});

it("the old budget endpoint is gone", async () => {
  expect((await signed("PUT", "/v1/tenants/x/budget", { budget_yen: 1 })).status).toBe(404);
});
