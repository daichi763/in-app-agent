import { SELF, env } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { handleAdmin } from "../src/admin";
import { PRESETS } from "../src/models";
import { EXPORT, NOTICE, seedRuns } from "./fixtures";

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
    { id: "draft", title: "下書きの手順", status: "draft", steps: 2, learned_version: "v1", learned_at: 5, verified_version: null, misses: 0, note: null, run: null },
    { id: "old", title: "古い手順", status: "approved", steps: 2, learned_version: "v1", learned_at: 5, verified_version: "v1", misses: 0, note: null, run: null },
    { id: "remind", title: "日報のリマインドを送る", status: "approved", steps: 2, learned_version: "v1", learned_at: 5, verified_version: "v2", misses: 2, note: null, run: null },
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

it("shows which of Mimo's buttons a guide is tied to, and takes the tie off", async () => {
  await seedGuides();
  expect(await (await g("GET", "/shiftnote/remind")).json<any>()).toMatchObject({ related_action: "send_report_reminders", related_label: null }); // written before the words were kept
  await env.DB.prepare("UPDATE guides SET related_label = 'リマインドを送る — 日報の未提出者にリマインドを送る。' WHERE app_id = 'shiftnote' AND id = 'remind'").run();
  expect(await (await g("GET", "/shiftnote/remind")).json<any>()).toMatchObject({ related_label: "リマインドを送る — 日報の未提出者にリマインドを送る。" });
  const r = await g("PATCH", "/shiftnote/remind", { related_action: null });
  expect(r.status).toBe(200);
  expect(await r.json<any>()).toMatchObject({ related_action: null, related_label: null, status: "approved", title: "日報のリマインドを送る", phrases: ["日報を催促したい"] });
  expect(await env.DB.prepare("SELECT related_action, related_label, status_at FROM guides WHERE app_id = 'shiftnote' AND id = 'remind'").first()).toEqual({ related_action: null, related_label: null, status_at: 10 });
  // Only learning ties a guide to a button.
  const back = await g("PATCH", "/shiftnote/remind", { related_action: "send_report_reminders" });
  expect(back.status).toBe(400);
  expect((await back.json<any>()).error).toMatch(/外す/);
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

// ---------- accounts (credits) ----------

const admin = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
  const r = await SELF.fetch(`https://mimo.test${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
};
/** A model call, as the live turn records it (the account always exists by then). */
const useCredits = async (app: string, tenant: string, credits: number, extra: { trigger?: string; user?: string; at?: number } = {}) => {
  await env.DB.prepare("INSERT OR IGNORE INTO accounts (app_id, tenant_id, created_month) VALUES (?, ?, '2000-01')").bind(app, tenant).run();
  return env.DB.prepare(
    "INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen, credits) VALUES (?, ?, ?, ?, ?, 'm', 0, 0, 0, 0, ?, ?)",
  ).bind(extra.at ?? Date.now(), app, tenant, extra.user ?? "u1", extra.trigger ?? "login", credits / 2, credits).run();
};

it("account pages need the admin token", async () => {
  expect((await admin("GET", "/v1/admin/accounts", undefined, null)).status).toBe(401);
  expect((await admin("GET", "/v1/admin/credit-months", undefined, "wrong")).status).toBe(401);
});

it("lists accounts across apps, those stopped first", async () => {
  await useCredits("acc-a", "fine", 10);
  await useCredits("acc-a", "empty", 1000); // allowance used, nothing bought
  await useCredits("acc-b", "capped", 10);
  await admin("PATCH", "/v1/admin/accounts/acc-b/capped", { cap: 5 });
  const r = await admin("GET", "/v1/admin/accounts");
  expect(r.status).toBe(200);
  expect(r.body.apps).toEqual(expect.arrayContaining(["acc-a", "acc-b"]));
  const mine = r.body.accounts.filter((a: any) => a.app_id.startsWith("acc-"));
  expect(mine.map((a: any) => [a.tenant_id, a.state])).toEqual([["capped", "stopped_cap"], ["empty", "stopped_no_credits"], ["fine", "ok"]]);
  expect(mine[2].last_used_at).toEqual(expect.any(Number));
  const onlyA = await admin("GET", "/v1/admin/accounts?app=acc-a&sort=tenant");
  expect(onlyA.body.accounts.map((a: any) => a.tenant_id)).toEqual(["empty", "fine"]);
});

it("shows one account with its history and this month's usage by trigger and user", async () => {
  await useCredits("acc-c", "one", 3, { trigger: "login", user: "u1" });
  await useCredits("acc-c", "one", 4, { trigger: "user_message", user: "u1" });
  await useCredits("acc-c", "one", 5, { trigger: "user_message", user: "u2" });
  const r = await admin("GET", "/v1/admin/accounts/acc-c/one");
  expect(r.status).toBe(200);
  expect(r.body.account).toMatchObject({ app_id: "acc-c", tenant_id: "one", used: 12 });
  expect(r.body.history.months[0]).toMatchObject({ used: 12, closed: false });
  expect(r.body.usage.by_trigger).toEqual(expect.arrayContaining([{ trigger: "login", calls: 1, credits: 3 }, { trigger: "user_message", calls: 2, credits: 9 }]));
  expect(r.body.usage.by_user).toEqual(expect.arrayContaining([{ user_id: "u1", calls: 2, credits: 7 }, { user_id: "u2", calls: 1, credits: 5 }]));
});

it("grant needs a reason and is redacted", async () => {
  expect(await admin("POST", "/v1/admin/accounts/acc-d/g/credits", { kind: "grant", credits: 100, ref_id: "op-1", note: "" })).toEqual({ status: 400, body: { error: "理由を書いてください。" } });
  const r = await admin("POST", "/v1/admin/accounts/acc-d/g/credits", { kind: "grant", credits: 100, ref_id: "op-1", note: "連絡先 090-1234-5678 のおわび" });
  expect(r.status).toBe(201);
  expect(r.body.account).toMatchObject({ purchased: 100 });
  expect(r.body.entry.note).not.toContain("090-1234-5678");
  expect(r.body.entry).toMatchObject({ kind: "grant", actor: "operator" });
  expect((await admin("POST", "/v1/admin/accounts/acc-d/g/credits", { kind: "purchase", credits: 100, ref_id: "op-2", note: "x" })).status).toBe(400);
});

it("adjust can be negative; the same ref_id is not added twice", async () => {
  const body = { kind: "adjust", credits: -40, ref_id: "op-3", note: "訂正" };
  expect((await admin("POST", "/v1/admin/accounts/acc-d/adj/credits", body)).status).toBe(201);
  const again = await admin("POST", "/v1/admin/accounts/acc-d/adj/credits", body);
  expect(again.status).toBe(200);
  expect(again.body.account).toMatchObject({ purchased: -40 });
  expect((await admin("POST", "/v1/admin/accounts/acc-d/adj/credits", { ...body, credits: 0, ref_id: "op-4" })).status).toBe(400);
});

it("operator can raise cap_max for one account", async () => {
  expect(await admin("PATCH", "/v1/admin/accounts/acc-e/big", { cap: 40000 })).toEqual({ status: 400, body: { error: "上限は天井（20000）以下にしてください。" } });
  expect((await admin("PATCH", "/v1/admin/accounts/acc-e/big", { cap_max: 50000, cap: 40000, name: "大口" })).body).toMatchObject({ cap: 40000, cap_max: 50000, name: "大口" });
});

it("saves service settings and refuses a default cap over the ceiling", async () => {
  expect((await admin("GET", "/v1/admin/credit-settings/acc-f")).body).toEqual({ allowance: 1000, cap: 5000, cap_max: 20000, multiplier: 2, saved: false });
  expect(await admin("PUT", "/v1/admin/credit-settings/acc-f", { allowance: 500, cap: 30000, cap_max: 20000, multiplier: 2 })).toEqual({ status: 400, body: { error: "上限の初期値は天井以下にしてください。" } });
  expect((await admin("PUT", "/v1/admin/credit-settings/acc-f", { allowance: 500, cap: 3000, cap_max: 20000, multiplier: 0 })).status).toBe(400);
  const ok = await admin("PUT", "/v1/admin/credit-settings/acc-f", { allowance: 500, cap: 3000, cap_max: 20000, multiplier: 2.5 });
  expect(ok).toEqual({ status: 200, body: { allowance: 500, cap: 3000, cap_max: 20000, multiplier: 2.5, saved: true } });
});

it("month summary separates real cost, credits and learning cost", async () => {
  await env.DB.prepare(
    "INSERT INTO usage_ledger (at, app_id, tenant_id, user_id, trigger, model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_yen, credits) VALUES (?, 'acc-g', 't', 'u', 'login', 'm', 0, 0, 0, 0, 10, 20)",
  ).bind(Date.now()).run();
  await admin("POST", "/v1/admin/accounts/acc-g/t/credits", { kind: "grant", credits: 50, ref_id: "op-g", note: "試用" });
  await env.DB.prepare("INSERT INTO credit_entries (at, app_id, tenant_id, kind, credits, ref_id, actor) VALUES (?, 'acc-g', 't', 'purchase', 300, 'p', 'service'), (?, 'acc-g', 't', 'refund', -100, 'r', 'service')")
    .bind(Date.now(), Date.now()).run();
  await env.DB.prepare("INSERT INTO learn_runs (app_id, version, trigger, status, created_at, cost_yen) VALUES ('acc-g', '1', 'manual', 'done', ?, 7)").bind(Date.now()).run();
  const r = await admin("GET", "/v1/admin/credit-months");
  expect(r.body.months.find((m: any) => m.app_id === "acc-g")).toEqual({ app_id: "acc-g", cost_yen: 10, credits_used: 20, credits_purchased: 300, credits_refunded: 100, credits_granted: 50, learn_cost_yen: 7 });
});

it("the account detail also gives the company's own values (null = the service's)", async () => {
  await admin("PATCH", "/v1/admin/accounts/acc-own/one", { allowance: 3000 });
  const r = await admin("GET", "/v1/admin/accounts/acc-own/one");
  expect(r.body.own).toEqual({ allowance: 3000, cap: null, cap_max: null });
});

// ---------- 代わりに操作 ----------

const runPatch = (id: string, body: unknown, token: string | null = TOKEN) => admin("PATCH", `/v1/admin/runs/shiftnote/${id}`, body, token);
const sql = (q: string, ...v: unknown[]) => env.DB.prepare(q).bind(...v).run();
/** The notices and the export with their runs, learned on v2 and waiting for the operator. */
async function seedWaiting() {
  await seedGuides();
  for (const t of ["guides", "guide_runs", "run_log", "feature_requests"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await seedRuns(env.DB, "v2");
  await sql("UPDATE guide_runs SET allowed = 0");
}

it("shows what a run does, its conditions and how often the screen did not fit", async () => {
  await seedWaiting();
  const now = Date.now();
  const log = (id: string, outcome: string | null, age: number) =>
    sql("INSERT INTO run_log (run_id, at, app_id, tenant_id, user_id, guide_id, title, effect, outcome) VALUES (?, ?, 'shiftnote', 't', 'u', 'create_notice', 't', 'change', ?)", id, now - age * 86_400_000, outcome);
  await log("a", "mismatch", 1);
  await log("b", "mismatch", 29);
  await log("c", "mismatch", 31);
  await log("d", "finished", 1);
  await sql("UPDATE guide_runs SET reason = '［保存する］を押すと書き込みがありました', warned = 1 WHERE guide_id = 'create_notice'");
  const r = await (await g("GET", "/shiftnote/create_notice")).json<any>();
  expect(r.run).toEqual({
    effect: "change", reason: "［保存する］を押すと書き込みがありました", allowed: false, warned: true, verified_version: "v2", download: false,
    lines: [
      { do: "click", label: "お知らせを作る" },
      { do: "fill", label: "題名の欄", param: "title" },
      { do: "fill", label: "本文の欄", param: "body" },
      { do: "click", label: "保存する" },
    ],
    params: NOTICE.params,
    mismatches: 2,
  });
  expect((await (await g("GET", "/shiftnote/export_reports")).json<any>()).run).toMatchObject({ effect: "view", download: true, warned: false, params: EXPORT.params, mismatches: 0 });
  expect((await (await g("GET", "/shiftnote/delete_notice")).json<any>()).run).toBeNull();
  // The list says where each run stands.
  await sql("UPDATE guide_runs SET allowed = 1 WHERE guide_id = 'export_reports'");
  const runs = async () => Object.fromEntries((await (await g("GET", "?app=shiftnote")).json<any>()).guides.map((x: any) => [x.id, x.run]));
  expect(await runs()).toEqual({ create_notice: "waiting", delete_notice: null, export_reports: "allowed" });
  await sql("UPDATE guide_runs SET effect = 'none' WHERE guide_id = 'export_reports'");
  expect((await runs()).export_reports).toBe("none");
});

it("a run whose row cannot be read does not hide its guide", async () => {
  await seedWaiting();
  await sql("UPDATE guide_runs SET steps = '{' WHERE guide_id = 'create_notice'");
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const r = await (await g("GET", "/shiftnote/create_notice")).json<any>();
  expect(r).toMatchObject({ id: "create_notice", run: null });
  expect((await runPatch("create_notice", { allowed: true })).status).toBe(404);
  err.mockRestore();
});

it("a run is allowed only for a guide in use that was checked and is not guidance only", async () => {
  await seedWaiting();
  const no = (error: string) => ({ status: 400, body: { error } });
  expect((await runPatch("create_notice", { allowed: true }, null)).status).toBe(401);
  await sql("UPDATE guides SET status = 'draft' WHERE id = 'create_notice'");
  expect(await runPatch("create_notice", { allowed: true })).toEqual(no("先に、この手順を［使う］にしてください。"));
  await sql("UPDATE guides SET status = 'approved' WHERE id = 'create_notice'");
  await sql("UPDATE guide_runs SET verified_version = NULL WHERE guide_id = 'create_notice'");
  expect(await runPatch("create_notice", { allowed: true })).toEqual(no("確かめられていない手順は使えません。"));
  await sql("UPDATE guide_runs SET verified_version = 'v2', effect = 'none' WHERE guide_id = 'create_notice'");
  expect(await runPatch("create_notice", { allowed: true })).toEqual(no("この手順は案内だけに使えます。"));
  expect((await env.DB.prepare("SELECT SUM(allowed) AS n FROM guide_runs").first<any>()).n).toBe(0);

  await sql("UPDATE guide_runs SET effect = 'change' WHERE guide_id = 'create_notice'");
  const ok = await runPatch("create_notice", { allowed: true });
  expect(ok).toMatchObject({ status: 200, body: { id: "create_notice", run: { allowed: true, effect: "change" } } });
  expect((await env.DB.prepare("SELECT allowed FROM guide_runs WHERE guide_id = 'export_reports'").first<any>()).allowed).toBe(0); // only this one

  // Taking the permission away always works.
  await sql("UPDATE guides SET status = 'broken' WHERE id = 'create_notice'");
  expect(await runPatch("create_notice", { allowed: false })).toMatchObject({ status: 200, body: { run: { allowed: false } } });
  for (const [app, id] of [["shiftnote", "delete_notice"], ["shiftnote", "nothing"], ["zz_other", "create_notice"]]) {
    expect((await admin("PATCH", `/v1/admin/runs/${app}/${id}`, { allowed: true })).status, `${app}/${id}`).toBe(404);
  }
});

it("a screen that sounds like careful work needs the check mark", async () => {
  await seedWaiting();
  await sql("UPDATE guide_runs SET warned = 1 WHERE guide_id = 'export_reports'");
  const error = "お金・権限・削除にかかわる作業かもしれません。そのデータが変わらないことを確かめて、印を付けてください。";
  for (const body of [{ allowed: true }, { allowed: true, ack: false }]) expect(await runPatch("export_reports", body)).toEqual({ status: 400, body: { error } });
  expect((await runPatch("export_reports", { allowed: true, ack: true })).body.run.allowed).toBe(true);
});

it("the words asked for a condition can change, its name cannot", async () => {
  await seedWaiting();
  const r = await runPatch("export_reports", { params: [{ name: "dept", ask: " どの部署の分ですか？ ", required: true }] });
  expect(r.status).toBe(200);
  expect(r.body.run.params).toEqual([EXPORT.params[0], EXPORT.params[1], { ...EXPORT.params[2], ask: "どの部署の分ですか？", required: true }]);
  expect(r.body.run.allowed).toBe(false);
  for (const bad of [
    { params: [{ name: "salary", ask: "いくらですか？", required: true }] },
    { params: [{ name: "from", ask: "あ".repeat(61), required: true }] },
    { params: [{ name: "from", ask: " ", required: true }] },
    { params: [{ name: "from", ask: "いつから？" }] },
    { params: [{ name: "from", ask: "いつから？", required: "yes" }] },
    { params: "from" },
    { allowed: "yes" },
    { ack: true },
    {},
    null,
    // Refused as a whole: a wrong condition does not let the permission through.
    { allowed: true, params: [{ name: "salary", ask: "いくらですか？", required: true }] },
  ]) {
    const x = await runPatch("export_reports", bad);
    expect(x.status, JSON.stringify(bad)).toBe(400);
    expect(x.body).toHaveProperty("error");
  }
  const row = await env.DB.prepare("SELECT allowed, params FROM guide_runs WHERE guide_id = 'export_reports'").first<any>();
  expect([row.allowed, JSON.parse(row.params)[0]]).toEqual([0, EXPORT.params[0]]);
});

it("editing a run leaves the guide as it is", async () => {
  await seedWaiting();
  const guide = () => env.DB.prepare("SELECT * FROM guides WHERE id = 'export_reports'").first<any>();
  const before = await guide();
  await runPatch("export_reports", { allowed: true, params: [{ name: "from", ask: "いつから？", required: false }] });
  expect(await guide()).toEqual(before);
});

it("lists and closes requests", async () => {
  await seedWaiting();
  const add = (app: string, wish: string, at: number) => sql("INSERT INTO feature_requests (at, app_id, tenant_id, wish, purpose) VALUES (?, ?, 't1', ?, '月末の報告')", at, app, wish);
  for (let i = 0; i < 101; i++) await add("shiftnote", `要望${i}`, 1000 + i);
  await add("zz_other", "ほかのアプリの要望", 5000);
  expect((await admin("GET", "/v1/admin/requests?app=shiftnote", undefined, null)).status).toBe(401);
  const { body } = await admin("GET", "/v1/admin/requests?app=shiftnote");
  expect(body.requests).toHaveLength(100);
  expect(body.requests[0]).toEqual({ id: expect.any(Number), at: 1100, tenant_id: "t1", wish: "要望100", purpose: "月末の報告", done: false });
  expect(body.requests.some((r: any) => r.wish === "ほかのアプリの要望")).toBe(false);

  const { id } = body.requests[0];
  expect((await admin("PATCH", `/v1/admin/requests/${id}`, { done: true }, null)).status).toBe(401);
  expect(await admin("PATCH", `/v1/admin/requests/${id}`, { done: true })).toEqual({ status: 200, body: { id, done: true } });
  const after = (await admin("GET", "/v1/admin/requests?app=shiftnote")).body.requests;
  expect(after.filter((r: any) => r.done).map((r: any) => r.id)).toEqual([id]);
  for (const bad of [{}, { done: 1 }, null]) expect((await admin("PATCH", `/v1/admin/requests/${id}`, bad)).status).toBe(400);
  expect((await admin("PATCH", "/v1/admin/requests/999999", { done: true })).status).toBe(404);
  expect((await admin("GET", "/v1/admin/requests")).status).toBe(400);
});
