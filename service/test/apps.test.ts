import { SELF, env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { AppClient, AppError, cachedManifest, getApp, validateManifest } from "../src/apps";
import { M } from "./fixtures";

const APP = { app_id: "shiftnote", base_url: "http://app.test", origin: "http://localhost:5173", secret_name: "APP_SECRET_SHIFTNOTE" };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

afterEach(() => vi.useRealTimers());

it("reads the app registry", async () => {
  await env.DB.prepare("INSERT INTO apps (app_id, base_url, origin, secret_name) VALUES (?, ?, ?, ?)").bind(APP.app_id, APP.base_url, APP.origin, APP.secret_name).run();
  expect(await getApp(env, "shiftnote")).toEqual(APP);
  expect(await getApp(env, "nope")).toBeNull();
});

it("sends the passport and parses attention", async () => {
  const seen: Request[] = [];
  const f = (async (input: RequestInfo, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return ok({ items: [], total: 0 });
  }) as typeof fetch;
  const list = await new AppClient(APP, "tok", f).attention();
  expect(list).toEqual({ items: [], total: 0 });
  expect(seen[0].url).toBe("http://app.test/mimo/attention");
  expect(seen[0].method).toBe("GET");
  expect(seen[0].headers.get("Authorization")).toBe("Bearer tok");
});

it("posts reads, actions with an idempotency key, and searches help", async () => {
  const seen: { url: string; method: string; body: string }[] = [];
  const f = (async (input: RequestInfo, init?: RequestInit) => {
    const r = new Request(input, init);
    seen.push({ url: r.url, method: r.method, body: r.method === "GET" ? "" : await r.text() });
    if (r.url.includes("/help/")) return ok([{ title: "a", body: "b" }]);
    if (r.url.includes("/actions/")) return ok({ ok: true, message: "done" });
    return ok({ rows: [1], total: 1 });
  }) as typeof fetch;
  const c = new AppClient(APP, "tok", f);
  expect(await c.read("get_shifts", { date: "2026-12-16" })).toEqual({ rows: [1], total: 1 });
  expect(await c.action("send_report_reminders", { employee_ids: ["e1"] }, "p1:p1o1")).toEqual({ ok: true, message: "done" });
  expect(await c.helpSearch("有給 申請")).toEqual([{ title: "a", body: "b" }]);
  expect(seen[0]).toEqual({ url: "http://app.test/mimo/read/get_shifts", method: "POST", body: JSON.stringify({ params: { date: "2026-12-16" } }) });
  expect(seen[1]).toEqual({ url: "http://app.test/mimo/actions/send_report_reminders", method: "POST", body: JSON.stringify({ params: { employee_ids: ["e1"] }, idempotency_key: "p1:p1o1" }) });
  expect(seen[2].url).toBe("http://app.test/mimo/help/search?q=%E6%9C%89%E7%B5%A6+%E7%94%B3%E8%AB%8B");
});

it("throws AppError on 500 and on timeout", async () => {
  const fail = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
  await expect(new AppClient(APP, "tok", fail).attention()).rejects.toMatchObject({ status: 500 });
  await expect(new AppClient(APP, "tok", fail).attention()).rejects.toBeInstanceOf(AppError);

  vi.useFakeTimers();
  const hang = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
  const p = new AppClient(APP, "tok", hang).attention();
  const settled = expect(p).rejects.toMatchObject({ status: 504 });
  await vi.advanceTimersByTimeAsync(10_000);
  await settled;
});

it("rejects a manifest with a bad action name or missing fields", () => {
  expect(validateManifest(M)).toEqual(M);
  expect(() => validateManifest({ ...M, actions: [{ ...M.actions[0], name: "Drop Table" }] })).toThrow(AppError);
  expect(() => validateManifest({ ...M, reads: [{ ...M.reads[0], name: "1read" }] })).toThrow(AppError);
  expect(() => validateManifest({ ...M, pages: undefined })).toThrow(AppError);
  expect(() => validateManifest({ ...M, actions: [{ ...M.actions[0], name: "open_page" }] })).toThrow(AppError);
  expect(() => validateManifest({ ...M, restricted_topics: ["契約終了日", 3] })).toThrow(AppError);
  expect(validateManifest({ ...M, restricted_topics: ["契約終了日"] }).restricted_topics).toEqual(["契約終了日"]);
  expect(() => validateManifest({ ...M, allow_run: "yes" })).toThrow(AppError);
  expect(validateManifest({ ...M, allow_run: true }).allow_run).toBe(true);
});

it("caches the manifest for five minutes per app, tenant and role", async () => {
  let calls = 0;
  const f = (async () => {
    calls++;
    return ok({ ...M, app_id: "cache-app" });
  }) as unknown as typeof fetch;
  const c = new AppClient({ ...APP, app_id: "cache-app" }, "tok", f);
  const who = { app_id: "cache-app", tenant_id: "t1", role: "manager" };
  vi.useFakeTimers();
  await cachedManifest(env, c, who);
  await cachedManifest(env, c, { ...who }); // same values, another object
  expect(calls).toBe(1);
  // the app may answer differently per tenant (options) or role: no sharing across them
  await cachedManifest(env, c, { ...who, tenant_id: "t2" });
  await cachedManifest(env, c, { ...who, role: "staff" });
  expect(calls).toBe(3);
  vi.advanceTimersByTime(5 * 60_000 + 1);
  await cachedManifest(env, c, who);
  expect(calls).toBe(4);
});

it("remembers the app's manifest version when it is read", async () => {
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name) VALUES (?, ?, ?, ?)").bind(APP.app_id, APP.base_url, APP.origin, APP.secret_name).run();
  const c = new AppClient(APP, "tok", (async () => ok({ ...M, version: "v7" })) as typeof fetch);
  await cachedManifest(env, c, { app_id: "shiftnote", tenant_id: "t-version", role: "manager" }, { fresh: true });
  const row = await env.DB.prepare("SELECT manifest_version, manifest_seen_at FROM apps WHERE app_id = 'shiftnote'").first<{ manifest_version: string; manifest_seen_at: number }>();
  expect(row?.manifest_version).toBe("v7");
  expect(row?.manifest_seen_at).toBeGreaterThan(0);
});

it("answers CORS preflight only for registered origins", async () => {
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name) VALUES (?, ?, ?, ?)").bind(APP.app_id, APP.base_url, APP.origin, APP.secret_name).run();
  const pre = (origin: string) =>
    SELF.fetch("https://mimo.test/v1/turn", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" } });
  const good = await pre("http://localhost:5173");
  expect(good.status).toBe(204);
  expect(good.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
  expect(good.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");
  const bad = await pre("http://evil.test");
  expect(bad.headers.get("Access-Control-Allow-Origin")).toBeNull();
  const health = await SELF.fetch("https://mimo.test/v1/health", { headers: { Origin: "http://localhost:5173" } });
  expect(health.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
});
