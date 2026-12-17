import { SELF, env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { handleAdmin } from "../src/admin";
import { PRESETS } from "../src/models";

const TOKEN = "test-admin-token";
const call = (method: string, body?: unknown, token: string | null = TOKEN) =>
  SELF.fetch("https://mimo.test/v1/admin/ai", {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM ai_settings").run();
  await env.DB.prepare("DELETE FROM usage_ledger WHERE app_id = 'admin-test'").run();
});

it("needs the admin token", async () => {
  expect((await call("GET", undefined, null)).status).toBe(401);
  expect((await call("GET", undefined, "wrong")).status).toBe(401);
  expect((await call("GET", undefined, TOKEN + "x")).status).toBe(401);
});

it("is off when no admin token is set", async () => {
  const r = await handleAdmin(new Request("https://mimo.test/v1/admin/ai", { headers: { Authorization: "Bearer " } }), { ...env, ADMIN_TOKEN: undefined }, Date.now());
  expect(r?.status).toBe(404);
});

it("shows the choice, the models with prices, which keys are set and this month's spend per model", async () => {
  const at = Date.now();
  await env.DB.prepare("INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen) VALUES (?, 'admin-test', 't', 'u', 'login', 'gpt-6.1-terra', 0, 0, 0, 0, 1.5), (?, 'admin-test', 't', 'u', 'login', 'gpt-6.1-terra', 0, 0, 0, 0, 2.5)")
    .bind(at, at).run();
  const r = await (await call("GET")).json<any>();
  expect(r.settings).toEqual({ provider: "anthropic", routes: PRESETS.anthropic });
  expect(r.models.find((m: any) => m.id === "gpt-6.1-terra")).toEqual({ id: "gpt-6.1-terra", provider: "openai", label: "GPT-6.1 Terra", short: false, input: 1, output: 5 });
  expect(r.presets).toEqual(PRESETS);
  expect(r.keys).toEqual({ anthropic: false, openai: false });
  expect(r.usage).toContainEqual({ model: "gpt-6.1-terra", calls: 2, yen: 4 });
  // The keys themselves never leave the service.
  expect(JSON.stringify(r)).not.toContain(TOKEN);
});

it("saves a valid choice and refuses a mixed one", async () => {
  const bad = await call("PUT", { provider: "openai", routes: { ...PRESETS.openai, login: "claude-sonnet-5-5" } });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toEqual({ error: "routes.login" });
  const ok = await call("PUT", { provider: "openai", routes: PRESETS.openai });
  expect(ok.status).toBe(200);
  expect((await ok.json<any>()).settings).toMatchObject({ provider: "openai", routes: PRESETS.openai });
  expect((await (await call("GET")).json<any>()).settings.provider).toBe("openai");
});

// ---------- screen guides ----------
const g = (method: string, path: string, body?: unknown, token: string | null = TOKEN) =>
  SELF.fetch(`https://mimo.test/v1/admin/guides${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function seedGuides() {
  await env.DB.prepare("DELETE FROM guides").run();
  await env.DB.prepare("DELETE FROM guide_targets").run();
  await env.DB.prepare("DELETE FROM guide_misses").run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name, manifest_version, manifest_seen_at) VALUES ('shiftnote', 'http://app.test', 'http://localhost:5173', 'S', 'v2', 1), ('zz_other', 'http://o.test', 'http://o.test', 'S', NULL, NULL)",
  ).run();
  await env.DB.prepare("INSERT INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', 'reports.remind', 'reports', 'リマインドボタン', '未提出の行のボタン', 'scope', '{}'), ('zz_other', 'x', 'p', 'X', '', 'one', '{}')").run();
  const steps = JSON.stringify([
    { page: "reports", target: "reports.remind", say: "［リマインド］を押します", advance: "click" },
    { page: "reports", target: "reports.remind", say: "送れたら完了です", advance: "next" },
  ]);
  const ins = (app: string, id: string, title: string, status: string, verified: string | null) =>
    env.DB.prepare(
      `INSERT INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, learned_version, learned_at, verified_version, status_at, updated_at)
       VALUES (?, ?, ?, '["日報を催促したい"]', ?, '["reports"]', 'send_report_reminders', ?, 'v1', 5, ?, 10, 10)`,
    ).bind(app, id, title, steps, status, verified);
  await ins("shiftnote", "remind", "日報のリマインドを送る", "approved", "v2").run();
  await ins("shiftnote", "old", "古い手順", "approved", "v1").run();
  await ins("shiftnote", "draft", "下書きの手順", "draft", null).run();
  await ins("zz_other", "secret", "他のアプリの手順", "approved", null).run();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO guide_misses (app_id, guide_id, step, tenant_id, user_id, at) VALUES ('shiftnote', 'remind', 1, 't1', 'u', ?), ('shiftnote', 'remind', 1, 't2', 'u', ?), ('shiftnote', 'remind', 0, 't1', 'u', ?)")
    .bind(now, now, now - 31 * 24 * 60 * 60_000).run();
}

it("the guide admin needs the admin token", async () => {
  expect((await g("GET", "?app=shiftnote", undefined, null)).status).toBe(401);
  expect((await g("GET", "/shiftnote/remind", undefined, "wrong")).status).toBe(401);
  expect((await g("PATCH", "/shiftnote/remind", { status: "disabled" }, null)).status).toBe(401);
});

it("lists an app's guides with their state, and how many stopped when the app's version changed", async () => {
  await seedGuides();
  const r = await (await g("GET", "?app=shiftnote")).json<any>();
  expect(r.apps).toEqual([{ app_id: "shiftnote", manifest_version: "v2" }, { app_id: "zz_other", manifest_version: null }]);
  expect(r.app).toBe("shiftnote");
  expect(r.current_version).toBe("v2");
  expect(r.stale).toBe(1); // "old": approved, verified on v1
  expect(r.guides).toEqual([
    { id: "draft", title: "下書きの手順", status: "draft", steps: 2, learned_version: "v1", learned_at: 5, verified_version: null, misses: 0, note: null },
    { id: "old", title: "古い手順", status: "approved", steps: 2, learned_version: "v1", learned_at: 5, verified_version: "v1", misses: 0, note: null },
    { id: "remind", title: "日報のリマインドを送る", status: "approved", steps: 2, learned_version: "v1", learned_at: 5, verified_version: "v2", misses: 2, note: null },
  ]);
  const first = await (await g("GET", "")).json<any>();
  expect(first.app).toBe("shiftnote"); // the first app when none is named
});

it("shows a guide's steps with the place names and misses per step", async () => {
  await seedGuides();
  const r = await (await g("GET", "/shiftnote/remind")).json<any>();
  expect(r).toMatchObject({ id: "remind", title: "日報のリマインドを送る", status: "approved", phrases: ["日報を催促したい"], related_action: "send_report_reminders", misses: 2 });
  expect(r.steps).toEqual([
    { page: "reports", target: { id: "reports.remind", label: "リマインドボタン", description: "未提出の行のボタン", kind: "scope", box: null }, say: "［リマインド］を押します", advance: "click", misses: 0, shot: null },
    { page: "reports", target: { id: "reports.remind", label: "リマインドボタン", description: "未提出の行のボタン", kind: "scope", box: null }, say: "送れたら完了です", advance: "next", misses: 2, shot: null },
  ]);
  expect((await g("GET", "/shiftnote/nope")).status).toBe(404);
  expect((await g("GET", "/shiftnote/secret")).status).toBe(404); // another app's guide
});

it("edits the title, phrases and says, and a status change moves status_at", async () => {
  await seedGuides();
  await env.DB.prepare("UPDATE guides SET verified_version = 'v2' WHERE app_id = 'shiftnote' AND id = 'draft'").run();
  const r = await (await g("PATCH", "/shiftnote/draft", { title: "日報を催促する", phrases: ["催促したい"], says: ["ここを押します", "これで完了です"], status: "approved" })).json<any>();
  expect(r).toMatchObject({ id: "draft", title: "日報を催促する", phrases: ["催促したい"], status: "approved" });
  expect(r.steps.map((s: any) => s.say)).toEqual(["ここを押します", "これで完了です"]);
  const row = await env.DB.prepare("SELECT status_at, updated_at FROM guides WHERE app_id = 'shiftnote' AND id = 'draft'").first<any>();
  expect(row.status_at).toBeGreaterThan(10);
  expect(row.updated_at).toBeGreaterThan(10);
  // a text-only edit leaves status_at alone
  await g("PATCH", "/shiftnote/remind", { title: "日報のリマインド" });
  const kept = await env.DB.prepare("SELECT status_at, updated_at, title FROM guides WHERE app_id = 'shiftnote' AND id = 'remind'").first<any>();
  expect(kept).toMatchObject({ status_at: 10, title: "日報のリマインド" });
  expect(kept.updated_at).toBeGreaterThan(10);
});

it("refuses edits past the limits, says that do not match the steps, and statuses the admin cannot set", async () => {
  await seedGuides();
  for (const bad of [
    { says: ["あ".repeat(61), "x"] },
    { says: ["一つだけ"] },
    { says: ["", "x"] },
    { status: "broken" },
    { title: "あ".repeat(41) },
    { title: "" },
    { phrases: Array.from({ length: 11 }, (_, i) => `言い換え${i}`) },
    { phrases: ["あ".repeat(41)] },
    { phrases: "文字列" },
    {},
  ]) {
    const r = await g("PATCH", "/shiftnote/remind", bad);
    expect(r.status, JSON.stringify(bad)).toBe(400);
    expect(await r.json<any>()).toHaveProperty("error");
  }
  expect((await g("PATCH", "/shiftnote/secret", { status: "disabled" })).status).toBe(404);
  expect((await g("PATCH", "/zz_other/remind", { status: "disabled" })).status).toBe(404);
});

// ---------- learning ----------

const L = (method: string, path: string, body?: unknown, token: string | null = TOKEN) =>
  SELF.fetch(`https://mimo.test/v1/admin/learn${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const ACCOUNT_BODY = { login_url: "http://localhost:5173/login", tenant_id: "learn", user_id: "learner", token_path: "/mimo/token", login_fields: null, model: null, cap_yen: 3000 };

async function seedLearn() {
  await seedGuides();
  for (const t of ["learn_accounts", "learn_runs", "learn_shots"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
}

it("the learning account is saved, with the login page on the app's own address only", async () => {
  await seedLearn();
  expect((await L("PUT", "/shiftnote/account", ACCOUNT_BODY, null)).status).toBe(401);
  const other = await L("PUT", "/shiftnote/account", { ...ACCOUNT_BODY, login_url: "https://evil.test/login" });
  expect(other.status).toBe(400);
  expect((await other.json<any>()).error).toMatch(/同じアドレス/);
  for (const bad of [
    { ...ACCOUNT_BODY, tenant_id: "" },
    { ...ACCOUNT_BODY, token_path: "mimo/token" },
    { ...ACCOUNT_BODY, model: "claude-haiku-5-5" },
    { ...ACCOUNT_BODY, model: "nope" },
    { ...ACCOUNT_BODY, cap_yen: -1 },
    { ...ACCOUNT_BODY, cap_yen: 1.5 },
    { ...ACCOUNT_BODY, login_fields: { user: 3 } },
    { ...ACCOUNT_BODY, login_url: "javascript:alert(1)" },
    { ...ACCOUNT_BODY, login_url: "http://app.test/login" }, // the app's server address, not the screens' (origin)
  ]) expect((await L("PUT", "/shiftnote/account", bad)).status, JSON.stringify(bad)).toBe(400);
  expect((await L("PUT", "/nope/account", ACCOUNT_BODY)).status).toBe(404);
  const noCap = await L("PUT", "/shiftnote/account", { ...ACCOUNT_BODY, cap_yen: null }); // an empty field keeps the default, not 0
  expect((await noCap.json<any>()).cap_yen).toBe(3000);
  const ok = await L("PUT", "/shiftnote/account", { ...ACCOUNT_BODY, login_fields: { user: "#login-id" }, model: "claude-opus-5-5" });
  expect(ok.status).toBe(200);
  const r = await (await L("GET", "?app=shiftnote")).json<any>();
  expect(r.account).toEqual({ app_id: "shiftnote", ...ACCOUNT_BODY, login_fields: { user: "#login-id" }, model: "claude-opus-5-5" });
  expect(r).toMatchObject({ app: "shiftnote", credentials_set: false, secret_name: "LEARN_LOGIN_SHIFTNOTE", default_model: "claude-opus-5-5", month_cost_yen: 0, runs: [], stale: 1 });
  expect(r.models.map((m: any) => m.id)).not.toContain("claude-haiku-5-5");
  expect(r.models.map((m: any) => m.id)).toContain("gpt-6.2-sol");
});

it("start queues a run, refuses a second one, and needs an account and credentials", async () => {
  await seedLearn();
  const kicked: string[] = [];
  const withCreds = { ...env, LEARN_LOGIN_SHIFTNOTE: '{"id":"a@b","password":"p"}' } as typeof env;
  const start = (e: typeof env) =>
    handleAdmin(new Request("https://mimo.test/v1/admin/learn/shiftnote/start", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } }), e, 1000, {
      kick: async (_e, app) => void kicked.push(app),
    });
  const noAccount = (await start(withCreds))!;
  expect(noAccount.status).toBe(400);
  expect((await noAccount.json<any>()).error).toBe("学習用アカウントが登録されていません。");
  await L("PUT", "/shiftnote/account", ACCOUNT_BODY);
  const noCreds = (await start(env))!;
  expect(noCreds.status).toBe(400);
  expect((await noCreds.json<any>()).error).toBe("ログイン情報（LEARN_LOGIN_SHIFTNOTE）が設定されていません。");
  const ok = (await start(withCreds))!;
  expect(ok.status).toBe(202);
  expect(kicked).toEqual(["shiftnote"]);
  const busy = (await start(withCreds))!;
  expect(busy.status).toBe(409);
  expect((await busy.json<any>()).error).toBe("学習はすでに動いています。");
  expect(kicked).toEqual(["shiftnote", "shiftnote"]); // a stuck run is woken again
  const r = await (await L("GET", "?app=shiftnote")).json<any>();
  expect(r.runs).toHaveLength(1);
  expect(r.runs[0]).toMatchObject({ trigger: "manual", status: "queued" });
  expect((await L("POST", "/shiftnote/start", undefined, null)).status).toBe(401);
});

it("a shot is served as a JPEG to the admin only", async () => {
  await seedLearn();
  await env.DB.prepare("INSERT INTO learn_shots (app_id, page, version, at, image, width, height) VALUES ('shiftnote', 'reports', 'v2', 77, ?, 1280, 900)")
    .bind(new Uint8Array([0xff, 0xd8, 0xff]))
    .run();
  expect((await L("GET", "/shiftnote/shots/reports", undefined, null)).status).toBe(401);
  const r = await L("GET", "/shiftnote/shots/reports");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toBe("image/jpeg");
  expect(r.headers.get("x-shot-at")).toBe("77");
  expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([0xff, 0xd8, 0xff]);
  expect((await L("GET", "/shiftnote/shots/nope")).status).toBe(404);
});

it("an unverified draft cannot be approved", async () => {
  await seedLearn();
  const r = await g("PATCH", "/shiftnote/draft", { status: "approved" });
  expect(r.status).toBe(400);
  expect((await r.json<any>()).error).toBe("確かめられていない手順は使えません。");
  expect((await env.DB.prepare("SELECT status FROM guides WHERE app_id = 'shiftnote' AND id = 'draft'").first<any>()).status).toBe("draft");
});

it("the guide list shows the note, and the detail the place's box and its page's shot", async () => {
  await seedLearn();
  await env.DB.prepare("UPDATE guides SET note = '1 番目の段: 場所が見つかりません' WHERE app_id = 'shiftnote' AND id = 'draft'").run();
  await env.DB.prepare(`UPDATE guide_targets SET box = '{"x":1,"y":2,"w":3,"h":4}' WHERE app_id = 'shiftnote' AND id = 'reports.remind'`).run();
  await env.DB.prepare("INSERT INTO learn_shots (app_id, page, version, at, image, width, height) VALUES ('shiftnote', 'reports', 'v2', 77, x'00', 1280, 900)").run();
  const list = await (await g("GET", "?app=shiftnote")).json<any>();
  expect(list.guides.find((x: any) => x.id === "draft").note).toBe("1 番目の段: 場所が見つかりません");
  const d = await (await g("GET", "/shiftnote/remind")).json<any>();
  expect(d.note).toBeNull();
  expect(d.steps[0].target.box).toEqual({ x: 1, y: 2, w: 3, h: 4 });
  expect(d.steps[0].shot).toEqual({ page: "reports", width: 1280, height: 900 });
});
