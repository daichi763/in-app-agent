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

test("manifest lists 6 pages, 6 reads and 5 actions, and lets Mimo operate the screens", async () => {
  const m = await (await call("/mimo/manifest")).json();
  assert.equal(m.app_id, "shiftnote");
  assert.deepEqual(m.pages.map((p) => p.id), ["dashboard", "attendance", "shifts", "reports", "notices", "employees"]);
  assert.equal(m.version, "2026-12-25.1");
  assert.equal(m.allow_run, true);
  assert.deepEqual(m.pages.map((p) => p.path), ["#dashboard", "#attendance", "#shifts", "#reports", "#notices", "#employees"]);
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

// ---------- 日報の CSV と、お知らせの画面 ----------

const screen = (path, body) => fetch(base + path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const notices = async () => (await (await screen("/api/state")).json()).state.notices;

test("the daily reports download as CSV for the period and the department", async () => {
  const r = await screen("/api/reports.csv?from=2026-11-01&to=2026-12-15&dept=");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^text\/csv; charset=utf-8/);
  assert.match(r.headers.get("content-disposition"), /^attachment; filename="reports-2026-11-01_2026-12-15\.csv"$/);
  const lines = (await r.text()).trim().split("\r\n");
  assert.equal(lines[0], "期間,2026-11-01,2026-12-15,すべて");
  assert.equal(lines[1], "従業員,状態");
  assert.ok(lines.includes("山田 太郎,提出済み") && lines.includes("伊藤 さくら,未提出"));

  const one = async (q) => (await (await screen(`/api/reports.csv?${q}`)).text()).trim().split("\r\n");
  const kitchen = await one("from=2026-12-15&to=2026-12-15&dept=" + encodeURIComponent("キッチン"));
  assert.equal(kitchen[0], "期間,2026-12-15,2026-12-15,キッチン");
  assert.ok(kitchen.length > 2 && kitchen.length < lines.length);
  // An earlier period has no one missing today's report.
  assert.ok(!(await one("from=2026-11-01&to=2026-11-30&dept=")).some((l) => l.includes("未提出")));
});

test("a CSV with a wrong period or department is refused", async () => {
  for (const q of ["from=2026-11-1&to=2026-11-30", "from=2026-11-01&to=", "from=2026-11-31&to=2026-12-01", "from=2026-12-02&to=2026-12-01", "from=2026-11-01&to=2026-11-30&dept=x"]) {
    assert.equal((await screen(`/api/reports.csv?${q}`)).status, 400, q);
  }
});

test("a notice is added once, and not at all without a title or a body", async () => {
  const before = await notices();
  assert.ok(before.length >= 2);
  const r = await screen("/api/notices", { title: " 年末の営業時間 ", body: "31日は18時までです。", scope: "店長だけ" });
  assert.equal(r.status, 200);
  const after = await notices();
  assert.equal(after.length, before.length + 1);
  const { id, at, ...added } = after[0]; // newest first
  assert.deepEqual(added, { title: "年末の営業時間", body: "31日は18時までです。", scope: "店長だけ" });
  assert.ok(id && at);
  assert.equal(new Set(after.map((n) => n.id)).size, after.length);

  for (const [body, fields] of [
    [{ title: " ", body: "本文", scope: "全員" }, ["title"]],
    [{ title: "題名", body: "", scope: "全員" }, ["body"]],
    [{ scope: "全員" }, ["title", "body"]],
    [{ title: "題名", body: "本文", scope: "社外" }, ["scope"]],
    [{ title: "あ".repeat(101), body: "本文", scope: "全員" }, ["title"]],
  ]) {
    const bad = await screen("/api/notices", body);
    assert.equal(bad.status, 400);
    assert.deepEqual((await bad.json()).fields, fields);
  }
  assert.equal((await notices()).length, before.length + 1);
});

test("a notice is deleted by its id, and a reset puts the notices back", async () => {
  const before = await notices();
  await screen("/api/notices", { title: "題名", body: "本文", scope: "全員" });
  assert.equal((await screen(`/api/notices/${before[0].id}/delete`, {})).status, 200);
  assert.deepEqual((await notices()).map((n) => n.title), ["題名", ...before.slice(1).map((n) => n.title)]);
  assert.equal((await screen(`/api/notices/${before[0].id}/delete`, {})).status, 404);
  await screen("/api/reset", {});
  assert.deepEqual(await notices(), before);
});

test("a message sent to one person does not appear among the notices", async () => {
  const before = await notices();
  const r = await call("/mimo/actions/send_notice", { method: "POST", body: { params: { employee_ids: ["e8"], message: "お疲れさまです" }, idempotency_key: "n1" } });
  assert.equal((await r.json()).ok, true);
  assert.deepEqual(await notices(), before);
});

test("help covers the new screens", async () => {
  const titles = async (q) => (await (await call(`/mimo/help/search?q=${encodeURIComponent(q)}`)).json()).map((a) => a.title);
  assert.equal((await titles("日報を CSV で書き出す"))[0], "日報を CSV で書き出すには");
  assert.equal((await titles("お知らせを作る"))[0], "お知らせを作るには");
});
