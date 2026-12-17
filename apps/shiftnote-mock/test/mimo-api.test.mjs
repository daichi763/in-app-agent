import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { signPassport } from "../passport.mjs";
import { createApp } from "../server.mjs";
import * as store from "../store.mjs";

const SECRET = "test-secret";
let server;
let base;

before(async () => {
  server = createApp({ secret: SECRET, serviceUrl: null });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => store.resetState());

const token = (over = {}) =>
  signPassport({ app_id: "shiftnote", tenant_id: "demo", user_id: "u0", name: "森", role: "manager", exp: Math.floor(Date.now() / 1000) + 600, ...over }, SECRET);
const call = (path, { method = "GET", body, auth = token() } = {}) =>
  fetch(base + path, { method, body: body && JSON.stringify(body), headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } });

test("rejects calls without a passport, with a bad one, or for another tenant", async () => {
  assert.equal((await call("/mimo/attention", { auth: null })).status, 401);
  assert.equal((await call("/mimo/attention", { auth: token().replace(/.$/, "x") })).status, 401);
  assert.equal((await call("/mimo/attention", { auth: token({ exp: 1 }) })).status, 401);
  assert.equal((await call("/mimo/attention", { auth: token({ tenant_id: "other" }) })).status, 403);
});

test("rejects a passport whose signature is written in an equivalent encoding", async () => {
  // "w" and "x" decode to the same bytes in the last character; this used to fail the test above 1 time in 16.
  let t = "";
  for (let i = 0; !t.endsWith("w"); i++) t = token({ user_id: `u${i}` });
  assert.equal((await call("/mimo/attention", { auth: t.slice(0, -1) + "x" })).status, 401);
});

test("issues a passport the API accepts", async () => {
  const r = await fetch(base + "/mimo/token", { method: "POST" });
  const { token: t, exp } = await r.json();
  assert.ok(exp > Date.now() / 1000);
  assert.equal((await call("/mimo/attention", { auth: t })).status, 200);
});

test("manifest lists 5 pages, 6 reads and 5 actions", async () => {
  const m = await (await call("/mimo/manifest")).json();
  assert.equal(m.app_id, "shiftnote");
  assert.deepEqual(m.pages.map((p) => p.id), ["dashboard", "attendance", "shifts", "reports", "employees"]);
  assert.equal(m.version, "2026-12-17.1");
  assert.deepEqual(m.pages.map((p) => p.path), ["#dashboard", "#attendance", "#shifts", "#reports", "#employees"]);
  assert.deepEqual(m.reads.map((r) => r.name), ["get_time_corrections", "get_shifts", "get_daily_reports", "get_overtime", "get_paid_leave", "get_employees"]);
  assert.deepEqual(m.actions.map((a) => a.name), ["approve_time_corrections", "reject_time_corrections", "contact_shift_candidates", "send_report_reminders", "send_notice"]);
  assert.deepEqual(m.admin_roles, ["manager"]);
  assert.ok(m.reads.every((r) => r.max_rows === 20));
});

test("the screen's own buttons change data through /api/action", async () => {
  const r = await call("/api/action", { method: "POST", body: { action: "approve_time_corrections", record_ids: ["tc1"] }, auth: null });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
  const s = await (await call("/api/state", { auth: null })).json();
  assert.equal(s.state.timeCorrections.find((t) => t.id === "tc1").status, "approved");
});

test("attention has no health reason and at most 3 suggested actions per item", async () => {
  const r = await call("/mimo/attention");
  const text = await r.text();
  assert.ok(!text.includes("体調不良"));
  const list = JSON.parse(text);
  assert.equal(list.total, 4);
  assert.deepEqual(list.items.map((i) => i.title), ["12/16 早番に欠員 1名", "打刻修正の承認待ち 2件", "中村 優さんの残業が上限に接近", "日報未提出 3名"]);
  assert.ok(list.items.every((i) => i.suggested_actions.length <= 3));
  assert.match(list.items[0].facts, /^伊藤 さくらさんから欠勤連絡/);
  store.simulate("absence");
  const after = await (await call("/mimo/attention")).text();
  assert.ok(!after.includes("家庭の事情") && !after.includes("体調不良"));
  assert.ok(JSON.parse(after).items.some((i) => i.title === "12/16 遅番に欠員 1名"));
});

test("reads are capped and drop free text", async () => {
  const tc = await (await call("/mimo/read/get_time_corrections", { method: "POST", body: { params: { status: "pending" } } })).json();
  assert.equal(tc.total, 2);
  assert.ok(tc.rows.every((row) => !("reason" in row)));
  const shifts = await (await call("/mimo/read/get_shifts", { method: "POST", body: { params: {} } })).text();
  assert.ok(!shifts.includes("体調不良"));
  const reports = await (await call("/mimo/read/get_daily_reports", { method: "POST", body: { params: {} } })).json();
  assert.ok(Array.isArray(reports.rows) && reports.rows.length <= 20);
  assert.equal((await call("/mimo/read/nope", { method: "POST", body: { params: {} } })).status, 404);
});

test("actions are idempotent", async () => {
  const body = { params: { record_ids: ["tc1"] }, idempotency_key: "p1:p1o1" };
  const r1 = await (await call("/mimo/actions/approve_time_corrections", { method: "POST", body })).json();
  const r2 = await (await call("/mimo/actions/approve_time_corrections", { method: "POST", body })).json();
  assert.equal(r1.ok, true);
  assert.deepEqual(r2, r1);
  assert.equal(store.kpis().pendingCorrections, 1);
  const bad = await call("/mimo/actions/approve_time_corrections", { method: "POST", body: { params: { record_ids: "tc2" }, idempotency_key: "x" } });
  assert.equal(bad.status, 400);
});

test("help search returns at most 3 articles", async () => {
  const hits = await (await call(`/mimo/help/search?q=${encodeURIComponent("打刻修正の承認")}`)).json();
  assert.ok(hits.length >= 1 && hits.length <= 3);
  assert.match(hits[0].title, /打刻修正/);
  assert.deepEqual(await (await call(`/mimo/help/search?q=${encodeURIComponent("zzzz")}`)).json(), []);
});

test("events are signed over time, method, path and body (as the service checks)", async () => {
  const { signedHeaders } = await import("../passport.mjs");
  const { createHmac } = await import("node:crypto");
  const body = '{"text":"欠勤連絡"}';
  const h = signedHeaders("shiftnote", "POST", "/v1/events", body, "k", 100);
  assert.equal(h["X-Mimo-Timestamp"], "100");
  assert.equal(h["X-Mimo-Signature"], createHmac("sha256", "k").update(`100.POST./v1/events.${body}`).digest("hex"));
});

const payload = (t) => JSON.parse(Buffer.from(t.split(".")[1], "base64url"));

test("the learning account logs in and gets its own passport", async () => {
  const bad = await fetch(base + "/api/login", { method: "POST", body: JSON.stringify({ id: "learner@example.com", password: "x" }) });
  assert.equal(bad.status, 401);
  const ok = await fetch(base + "/api/login", { method: "POST", body: JSON.stringify({ id: "learner@example.com", password: "learn-pass" }) });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /sn_user=learner/);
  assert.match(cookie, /HttpOnly/);
  const t = await (await fetch(base + "/mimo/token", { method: "POST", headers: { cookie: "sn_user=learner" } })).json();
  assert.deepEqual([payload(t.token).tenant_id, payload(t.token).user_id], ["learn", "learner"]);
  const plain = await (await fetch(base + "/mimo/token", { method: "POST" })).json();
  assert.equal(payload(plain.token).tenant_id, "demo");
});

test("the learning account can read the manifest; other tenants still cannot", async () => {
  assert.equal((await call("/mimo/manifest", { auth: token({ tenant_id: "learn", user_id: "learner" }) })).status, 200);
  assert.equal((await call("/mimo/manifest", { auth: token({ tenant_id: "other" }) })).status, 403);
});

test("the login page has the id and password fields and a submit button, and no Mimo widget", async () => {
  const html = await (await fetch(base + "/login")).text();
  assert.match(html, /name="id"/);
  assert.match(html, /type="password"/);
  assert.match(html, /type="submit"/);
  assert.doesNotMatch(html, /mimo\.v1\.js/);
});
