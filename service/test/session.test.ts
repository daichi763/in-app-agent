import * as cfTest from "cloudflare:test";
import { SELF, env } from "cloudflare:test";

// The typed generic recurses too deeply for tsc on this Env; tests only need `any`.
const runInDurableObject = (cfTest as any).runInDurableObject as (stub: unknown, fn: (obj: any, ctx: DurableObjectState) => Promise<void>) => Promise<void>;
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signPassport } from "../src/auth";
import type { AgentEvent, AttentionItem, Manifest } from "../src/contract";
import worker from "../src/index";
import { RETENTION_MS, roomName } from "../src/session";
import { forgetManifest } from "../src/apps";
import { M } from "./fixtures";

const SECRET = "test-shiftnote-secret";
const BASE = "http://app.test";
const item: AttentionItem = {
  id: "rep:e1", kind: "reports", priority: "low", title: "日報未提出 1名", facts: "鈴木さん（090-1234-5678）",
  suggested_actions: [{ action: "send_report_reminders", label: "リマインドを送る", params: { employee_ids: ["e1"] } }], page: "reports",
};

let manifest: Manifest;
let actionCalls: { url: string; body: any; auth: string | null }[];
let actionReply: () => Response;
let attentionReply: () => Response;
let tenant: string;
let n = 0;

beforeEach(async () => {
  tenant = `t${++n}`;
  manifest = { ...M, version: `v${n}` };
  actionCalls = [];
  actionReply = () => Response.json({ ok: true, message: "鈴木さんにリマインドを送りました。" });
  attentionReply = () => Response.json({ items: [item], total: 1 });
  await env.DB.prepare("INSERT OR REPLACE INTO apps (app_id, base_url, origin, secret_name) VALUES ('shiftnote', ?, 'http://localhost:5173', 'APP_SECRET_SHIFTNOTE')").bind(BASE).run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const path = new URL(req.url).pathname;
    if (path === "/mimo/manifest") return Response.json(manifest);
    if (path === "/mimo/attention") return attentionReply();
    if (path.startsWith("/mimo/actions/")) {
      actionCalls.push({ url: req.url, body: await req.json(), auth: req.headers.get("Authorization") });
      return actionReply();
    }
    return new Response("not found", { status: 404 });
  });
});
afterEach(() => vi.restoreAllMocks());

const passport = (user = "u0", t = tenant) => signPassport({ app_id: "shiftnote", tenant_id: t, user_id: user, name: "森", role: "manager", exp: Math.floor(Date.now() / 1000) + 600 }, SECRET);
const post = async (path: string, body: unknown, token?: string) =>
  SELF.fetch(`https://mimo.test${path}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });

async function events(res: Response): Promise<AgentEvent[]> {
  const text = await res.text();
  return text.split("\n\n").filter((c) => c.startsWith("data: ")).map((c) => JSON.parse(c.slice(6)));
}
const login = async (token: string) => events(await post("/v1/turn", { trigger: { kind: "login", page: "dashboard" } }, token));
const state = async (token: string) => (await SELF.fetch("https://mimo.test/v1/state", { headers: { Authorization: `Bearer ${token}` } })).json<any>();

it("401 without passport, and a passport cannot reach another user's room", async () => {
  expect((await post("/v1/turn", { trigger: { kind: "login", page: "dashboard" } })).status).toBe(401);
  const bad = await post("/v1/turn", { trigger: { kind: "login", page: "dashboard" } }, "x.y.z");
  expect(bad.status).toBe(401);
  expect(await bad.json()).toEqual({ error: "passport_invalid" });
  const u1 = await passport("u1");
  const u2 = await passport("u2");
  const ev = await events(await post("/v1/turn", { trigger: { kind: "login", page: "dashboard" }, user_id: "u2", tenant_id: "other" }, u1));
  expect(ev.at(-1)).toEqual({ type: "done" });
  expect((await state(u1)).openProposals).toHaveLength(1);
  expect((await state(u2)).openProposals).toHaveLength(0);
});

it("an expired passport says so", async () => {
  const old = await signPassport({ app_id: "shiftnote", tenant_id: tenant, user_id: "u0", name: "森", role: "manager", exp: 100 }, SECRET);
  const r = await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, old);
  expect(r.status).toBe(401);
  expect(await r.json()).toEqual({ error: "passport_expired" });
});

it("passes the open screen from the widget to the model, without query strings", async () => {
  const token = await passport();
  const stub = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  await runInDurableObject(stub, async (obj) => {
    obj.env = { ...obj.env, AGENT_MODE: "live", ANTHROPIC_API_KEY: "test-key" };
  });
  const sent: any[] = [];
  const appFetch = (globalThis.fetch as any).getMockImplementation();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    if (new URL(req.url).hostname === "api.anthropic.com") {
      sent.push(await req.json());
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: "test" } }, { status: 400 });
    }
    return appFetch(input, init);
  });
  await events(await post("/v1/turn", { trigger: { kind: "user_message", text: "この画面は？" }, view: { page: "シフト", path: "/app?name=鈴木#shifts" } }, token));
  expect(sent).toHaveLength(1);
  const prompt = JSON.stringify(sent[0].messages);
  expect(prompt).toContain("[表示中の画面] シフト（shifts）");
  expect(prompt).not.toContain("鈴木");
  // A malformed view is ignored, not refused.
  const r = await post("/v1/turn", { trigger: { kind: "user_message", text: "?" }, view: 5 }, token);
  expect(r.status).toBe(200);
  await r.text();
});

it("answers on OpenAI once the admin chose it, with the OpenAI key", async () => {
  await env.DB.prepare("INSERT OR REPLACE INTO ai_settings (id, provider, routes, updated_at) VALUES (1, 'openai', ?, 0)")
    .bind(JSON.stringify({ login: "gpt-6.1-terra", user_message: "gpt-6.1-terra", external_event: "gpt-6-luna", action_result: "gpt-6-luna" })).run();
  try {
    const token = await passport();
    const stub = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
    await runInDurableObject(stub, async (obj) => {
      obj.env = { ...obj.env, AGENT_MODE: "live", ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: "sk-test" };
    });
    const sent: { auth: string | null; body: any }[] = [];
    const appFetch = (globalThis.fetch as any).getMockImplementation();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      if (new URL(req.url).hostname === "api.openai.com") {
        sent.push({ auth: req.headers.get("Authorization"), body: await req.json() });
        const done = { model: "gpt-6.1-terra", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "はい、ここは日報の画面です。" }] }], usage: { input_tokens: 100, output_tokens: 10 } };
        return new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "はい、ここは日報の画面です。" })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: done })}\n\n`);
      }
      return appFetch(input, init);
    });
    const ev = await events(await post("/v1/turn", { trigger: { kind: "user_message", text: "ここは？" }, view: { page: "日報" } }, token));
    expect(sent).toHaveLength(1);
    expect(sent[0].auth).toBe("Bearer sk-test");
    expect(sent[0].body).toMatchObject({ model: "gpt-6.1-terra", store: false, stream: true });
    expect(ev.filter((e) => e.type === "text").map((e: any) => e.text).join("")).toBe("はい、ここは日報の画面です。");
    // Without the OpenAI key, the rules answer instead.
    await runInDurableObject(stub, async (obj) => {
      obj.env = { ...obj.env, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: "sk-ant" };
    });
    const rules = await events(await post("/v1/turn", { trigger: { kind: "user_message", text: "ここは？" } }, token));
    expect(sent).toHaveLength(1);
    expect(rules.find((e) => e.type === "mode")).toEqual({ type: "mode", mode: "rules" });
  } finally {
    await env.DB.prepare("DELETE FROM ai_settings").run();
  }
});

it("rejects unknown triggers", async () => {
  const r = await post("/v1/turn", { trigger: { kind: "page_view", page: "x" } }, await passport());
  expect(r.status).toBe(400);
});

it("rules mode: login emits mode, text, proposals and done", async () => {
  const ev = await login(await passport());
  expect(ev[0]).toEqual({ type: "mode", mode: "rules" });
  expect(ev.find((e) => e.type === "proposals")).toMatchObject({ proposals: [{ id: "p1", title: "日報未提出 1名" }] });
  expect(ev.at(-1)).toEqual({ type: "done" });
});

it("executes an action exactly once", async () => {
  const tok = await passport();
  await login(tok);
  const r1 = await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok);
  expect(r1.status).toBe(200);
  expect(await r1.json()).toEqual({ ok: true, message: "鈴木さんにリマインドを送りました。", kind: "executed", proposalTitle: "日報未提出 1名", optionLabel: "リマインドを送る", remaining: 0, open: false });
  const r2 = await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok);
  expect(r2.status).toBe(409);
  expect(actionCalls).toHaveLength(1);
  expect(actionCalls[0].url).toBe(`${BASE}/mimo/actions/send_report_reminders`);
  expect(actionCalls[0].body).toEqual({ params: { employee_ids: ["e1"] }, idempotency_key: "p1:p1o1" });
  expect(actionCalls[0].auth).toBe(`Bearer ${tok}`);
  expect((await post("/v1/choose", { proposalId: "p9", optionId: "p9o1" }, tok)).status).toBe(404);
});

it("keeps the proposal open when the app fails", async () => {
  const tok = await passport();
  await login(tok);
  actionReply = () => new Response("boom", { status: 500 });
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: false, message: "処理できませんでした。少し待ってからもう一度お試しください。", remaining: 1, open: true });
  actionReply = () => Response.json({ ok: true, message: "送りました。" });
  const again = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok)).json<any>();
  expect(again).toMatchObject({ ok: true, remaining: 0, open: false });
});

it("closes the proposal when the app answers ok:false", async () => {
  const tok = await passport();
  await login(tok);
  actionReply = () => Response.json({ ok: false, message: "すでに送信済みです。" });
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: false, message: "すでに送信済みです。", kind: "executed", remaining: 0, open: false });
});

it("refuses an action that disappeared from the manifest", async () => {
  const tok = await passport();
  await login(tok);
  manifest = { ...manifest, version: "next", actions: manifest.actions.filter((a) => a.name !== "send_report_reminders") };
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: false, message: "この操作は今は使えません。", remaining: 0, open: false });
  expect(actionCalls).toHaveLength(0);
});

it("refuses a card whose params no longer fit the action's schema", async () => {
  const tok = await passport();
  await login(tok);
  manifest = {
    ...manifest,
    version: "next",
    actions: manifest.actions.map((a) =>
      a.name === "send_report_reminders" ? { ...a, params: { type: "object", required: ["employee_ids", "date"], properties: { employee_ids: { type: "array" }, date: { type: "string" } } } } : a,
    ),
  };
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: false, message: "この操作は今は使えません。", remaining: 0, open: false });
  expect(actionCalls).toHaveLength(0);
});

it("closes the card when the app refuses the request (4xx); only 5xx and timeouts can be retried", async () => {
  const tok = await passport();
  await login(tok);
  actionReply = () => Response.json({ error: "forbidden" }, { status: 403 });
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: false, message: "この操作は実行できませんでした。権限や内容をアプリの画面で確かめてください。", remaining: 0, open: false });
});

it.each([401, 408, 429])("keeps the card open when the app answers %i (it can pass on a later try)", async (status) => {
  const tok = await passport();
  await login(tok);
  actionReply = () => new Response("later", { status });
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: false, message: "処理できませんでした。少し待ってからもう一度お試しください。", remaining: 1, open: true });
});

it("dismiss and open_page never call the app", async () => {
  const tok = await passport();
  await login(tok);
  const nav = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o2" }, tok)).json<any>();
  expect(nav).toMatchObject({ ok: true, kind: "navigate", page: "reports", remaining: 1, open: true });
  await runInDurableObject(env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0"))) as any, async (obj: any) => {
    obj.room.store.proposals.get("p1").options.push({ id: "p1o3", label: "見送る", action: "dismiss" });
  });
  const dis = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o3" }, tok)).json<any>();
  expect(dis).toMatchObject({ ok: true, kind: "executed", message: "「日報未提出 1名」は今回は見送りました。", remaining: 0 });
  expect(actionCalls).toHaveLength(0);
});

it("logs redacted proposals", async () => {
  const tok = await passport();
  await login(tok);
  await post("/v1/choose", { proposalId: "p1", optionId: "p1o1" }, tok);
  const row = await env.DB.prepare("SELECT * FROM proposal_log WHERE tenant_id = ?").bind(tenant).first<any>();
  expect(row).toMatchObject({ user_id: "u0", proposal_id: "p1", option_label: "リマインドを送る", action: "send_report_reminders", result_ok: 1 });
  expect(row.summary).not.toContain("090-1234-5678");
  expect(row.summary).toContain("***");
});

it("serializes turns of the same room", async () => {
  const tok = await passport();
  const order: string[] = [];
  const read = async (tag: string, res: Response) => {
    for (const e of await events(res)) order.push(`${tag}:${e.type}`);
  };
  const [a, b] = await Promise.all([
    post("/v1/turn", { trigger: { kind: "login", page: "dashboard" } }, tok),
    post("/v1/turn", { trigger: { kind: "user_message", text: "こんにちは" } }, tok),
  ]);
  await Promise.all([read("A", a), read("B", b)]);
  // whichever ran first, its done comes before the other's first event
  const firstDone = order.findIndex((x) => x.endsWith(":done"));
  const firstTag = order[firstDone].split(":")[0];
  expect(order.slice(0, firstDone + 1).every((x) => x.startsWith(firstTag))).toBe(true);
});

it("state reports open proposals and the month's credits", async () => {
  const tok = await passport();
  await login(tok);
  const s = await state(tok);
  expect(s.openProposals).toEqual([{ id: "p1", title: "日報未提出 1名", summary: "鈴木さん（090-1234-5678）", priority: "low", options: [{ id: "p1o1", label: "リマインドを送る", action: "send_report_reminders" }, { id: "p1o2", label: "画面を開く", action: "open_page", page: "reports" }] }]);
  expect(s.credits).toEqual({ used: 0, cap: 5000, state: "ok" });
  expect(s.budget).toBeUndefined();
});

it("alarm wipes the room and cron purges old logs", async () => {
  const tok = await passport();
  await login(tok);
  const stub = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  await runInDurableObject(stub as any, async (obj: any, ctx: DurableObjectState) => {
    expect(await ctx.storage.getAlarm()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    await ctx.storage.put("state", { ...(await ctx.storage.get<any>("state")), lastActive: Date.now() - 31 * 86_400_000 });
    await obj.alarm();
    expect(await ctx.storage.get("state")).toBeUndefined();
  });
  const old = Date.now() - 31 * 86_400_000;
  await env.DB.prepare("INSERT INTO proposal_log (at, app_id, tenant_id, user_id, proposal_id, title, summary, option_label, action, result_ok, result_message) VALUES (?, 'shiftnote', ?, 'u0', 'p0', 't', 's', 'l', 'a', 1, 'm'), (?, 'shiftnote', ?, 'u0', 'p00', 't', 's', 'l', 'a', 1, 'm')")
    .bind(old, tenant, Date.now(), tenant).run();
  await worker.scheduled({ cron: "17 3 * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, {} as ExecutionContext);
  const left = await env.DB.prepare("SELECT proposal_id FROM proposal_log WHERE tenant_id = ?").bind(tenant).all<any>();
  expect(left.results.map((r) => r.proposal_id)).toEqual(["p00"]);
});

it("prunes the room on save: nothing older than 30 days, closed cards and notes bounded", async () => {
  const tok = await passport();
  const stub = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  const day = 86_400_000;
  await runInDurableObject(stub as any, async (obj: any) => {
    const card = (id: string, status: string, createdAt: number) => ({ id, title: "t", summary: "s", priority: "low", status, createdAt, options: [] });
    obj.room.store.proposals.set("old", card("old", "open", Date.now() - 31 * day));
    for (let i = 0; i < 60; i++) obj.room.store.proposals.set(`c${i}`, card(`c${i}`, "done", Date.now() - 1000 + i));
    obj.room.messages = [{ role: "user", content: "古い会話" }];
    obj.room.messagesSince = Date.now() - 31 * day;
    obj.room.notes = Array.from({ length: 30 }, (_, i) => `note${i}`);
  });
  await post("/v1/turn", { trigger: { kind: "user_message", text: "こんにちは" } }, tok).then((r) => r.text());
  await runInDurableObject(stub as any, async (_obj: any, ctx: DurableObjectState) => {
    const s = await ctx.storage.get<any>("state");
    const ids = s.proposals.map(([id]: [string]) => id);
    expect(ids).not.toContain("old");
    expect(ids.filter((id: string) => id.startsWith("c"))).toHaveLength(50);
    expect(ids).toContain("c59");
    expect(s.notes).toHaveLength(20);
    expect(s.notes.at(-1)).toBe("note29");
    expect(s.messages).toEqual([]);
  });
});

it("ends the turn stream even when saving fails", async () => {
  const tok = await passport();
  const stub = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  await runInDurableObject(stub as any, async (_obj: any, ctx: DurableObjectState) => {
    vi.spyOn(ctx.storage, "put").mockRejectedValue(new Error("storage full"));
  });
  const got = await events(await post("/v1/turn", { trigger: { kind: "user_message", text: "こんにちは" } }, tok));
  expect(got.at(-1)).toEqual({ type: "done" });
});

it("rooms cannot collide through ':' in tenant or user ids", async () => {
  const one = await passport("c", `${tenant}:b`);
  const two = await passport("b:c", tenant);
  await login(one);
  expect((await state(one)).openProposals.length).toBeGreaterThan(0);
  expect((await state(two)).openProposals).toEqual([]);
});

it("a long page name (a document title) is cut, not refused", async () => {
  const tok = await passport();
  const r = await post("/v1/turn", { trigger: { kind: "login", page: "管理画面".repeat(80) } }, tok);
  expect(r.status).toBe(200);
  expect((await events(r)).at(-1)).toEqual({ type: "done" });
  const bad = await post("/v1/turn", { trigger: { kind: "action_result", proposalTitle: "t", optionLabel: "l", result: "r", ok: "yes" } }, tok);
  expect(bad.status).toBe(400);
});

it("a dismiss option (older cards) declines the item: it stays away after the next login too, and the login count is saved", async () => {
  const tok = await passport();
  const room = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  await login(tok);
  await runInDurableObject(room as any, async (obj: any) => {
    expect(obj.room.store.logins).toBe(1);
    obj.room.store.proposals.get("p1").options.push({ id: "p1o3", label: "見送る", action: "dismiss" });
  });
  await post("/v1/choose", { proposalId: "p1", optionId: "p1o3" }, tok);
  const ev = await events(await post("/v1/turn", { trigger: { kind: "external_event", text: "日報の締め切り" } }, tok));
  expect(ev.filter((e) => e.type === "proposals")).toEqual([]);
  await runInDurableObject(room as any, async (_obj: any, ctx: DurableObjectState) => {
    const s: any = await ctx.storage.get("state");
    expect(s.logins).toBe(1);
    expect(new Map(s.proposals).get("p1")).toMatchObject({ status: "dismissed", closedAtLogin: 1 });
    expect(s.declined).toEqual([{ kind: "rep:e1", facts: expect.stringMatching(/^[0-9a-f]{8}$/), at: expect.any(Number) }]);
  });
  const again = await login(tok);
  expect(again.find((e) => e.type === "proposals")).toBeUndefined();
});

const defer = (token: string, proposalId: string, how: string) => post("/v1/defer", { proposalId, how }, token);

it("later hides the card from state and login until it wakes", async () => {
  const tok = await passport();
  await login(tok);
  const [c] = (await state(tok)).openProposals;
  const res = await defer(tok, c.id, "later");
  expect(res.status).toBe(200);
  const r = await res.json<any>();
  expect(r).toMatchObject({ ok: true, message: "「日報未提出 1名」は3時間後にもう一度お知らせします。", proposalTitle: "日報未提出 1名", remaining: 0 });
  expect(r.wakeAt).toBeGreaterThan(Date.now() + 3 * 3_600_000 - 60_000);
  expect(r.wakeAt).toBeLessThanOrEqual(Date.now() + 3 * 3_600_000);
  expect(r.wakeIn).toBeGreaterThan(3 * 3_600_000 - 60_000);
  expect(r.wakeIn).toBeLessThanOrEqual(3 * 3_600_000);
  const s = await state(tok);
  expect(s.openProposals).toEqual([]);
  expect(s.wakeAt).toBe(r.wakeAt);
  const again = await login(tok);
  expect(again.find((e) => e.type === "proposals")).toBeUndefined();
  expect(again.filter((e) => e.type === "text").map((e: any) => e.text).join("")).toContain("いま対応が必要なことはありません");
  const room = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  await runInDurableObject(room as any, async (obj: any) => {
    obj.room.store.proposals.get(c.id).snoozedUntil = Date.now() - 1;
  });
  const woke = await state(tok);
  expect(woke.openProposals.map((p: any) => p.id)).toEqual([c.id]);
  expect(woke.woke).toEqual([c.id]); // the widget says 「後回しにしていた…」 only for these
  expect(woke.wakeAt).toBeUndefined();
  expect(woke.wakeIn).toBeUndefined();
});

it("decline keeps the item away on the next login, and brings it back when its facts change", async () => {
  const tok = await passport();
  await login(tok);
  const [c] = (await state(tok)).openProposals;
  const r = await (await defer(tok, c.id, "decline")).json<any>();
  expect(r).toMatchObject({ ok: true, message: "「日報未提出 1名」はもう出しません。内容が変わったらお知らせします。", remaining: 0 });
  expect((await state(tok)).openProposals).toEqual([]);
  expect((await login(tok)).find((e) => e.type === "proposals")).toBeUndefined();
  attentionReply = () => Response.json({ items: [{ ...item, facts: "鈴木さん・佐藤さん" }], total: 1 });
  expect((await login(tok)).find((e) => e.type === "proposals")).toMatchObject({ proposals: [{ title: "日報未提出 1名" }] });
});

it("decline still closes when the attention list cannot be read", async () => {
  const tok = await passport();
  await login(tok);
  const [c] = (await state(tok)).openProposals;
  attentionReply = () => new Response("down", { status: 500 });
  const res = await defer(tok, c.id, "decline");
  expect(res.status).toBe(200);
  expect((await state(tok)).openProposals).toEqual([]);
  attentionReply = () => Response.json({ items: [{ ...item, facts: "別の内容" }], total: 1 });
  expect((await login(tok)).find((e) => e.type === "proposals")).toBeUndefined(); // facts unknown: kept away whatever they are
});

it("declining a card without kind keeps its item away, found by the card's job", async () => {
  const tok = await passport();
  await login(tok);
  const room = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  await runInDurableObject(room as any, async (obj: any) => {
    delete obj.room.store.proposals.get("p1").kind; // as an AI card made without source_id
  });
  expect((await defer(tok, "p1", "decline")).status).toBe(200);
  expect((await login(tok)).find((e) => e.type === "proposals")).toBeUndefined();
});

it("declining a card whose item already left the list keeps nothing back", async () => {
  const tok = await passport();
  await login(tok);
  attentionReply = () => Response.json({ items: [], total: 0 });
  expect((await defer(tok, "p1", "decline")).status).toBe(200);
  attentionReply = () => Response.json({ items: [{ ...item, facts: "来月の分" }], total: 1 });
  expect((await login(tok)).find((e) => e.type === "proposals")).toMatchObject({ proposals: [{ title: "日報未提出 1名" }] });
});

it("cards that were never put off are not marked as woke", async () => {
  const tok = await passport();
  await login(tok);
  expect((await state(tok)).woke).toEqual([]);
});

it("later changes nothing when its log cannot be written, so pressing again works", async () => {
  const tok = await passport();
  await login(tok);
  await env.DB.exec("ALTER TABLE proposal_log RENAME TO proposal_log_off");
  try {
    // The room throws; the Worker turns it into a 500 (in tests the error reaches the caller).
    const failed = await defer(tok, "p1", "later").then((r) => r.status, () => "threw");
    expect([500, "threw"]).toContain(failed);
  } finally {
    await env.DB.exec("ALTER TABLE proposal_log_off RENAME TO proposal_log");
  }
  expect((await state(tok)).openProposals.map((p: any) => p.id)).toEqual(["p1"]);
  expect((await defer(tok, "p1", "later")).status).toBe(200);
});

it("a second defer on the same card is refused", async () => {
  const tok = await passport();
  await login(tok);
  const [c] = (await state(tok)).openProposals;
  expect((await defer(tok, c.id, "later")).status).toBe(200);
  const twice = await defer(tok, c.id, "later");
  expect(twice.status).toBe(409);
  expect(await twice.json()).toEqual({ ok: false, message: "この提案はすでに処理済みです。" });
  expect((await defer(tok, c.id, "decline")).status).toBe(409);
});

it("defer checks its body and the card", async () => {
  const tok = await passport();
  await login(tok);
  expect((await defer(tok, "p1", "soon")).status).toBe(400);
  expect((await defer(tok, "p".repeat(21), "later")).status).toBe(400);
  expect((await post("/v1/defer", { how: "later" }, tok)).status).toBe(400);
  const unknown = await defer(tok, "p99", "later");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual({ ok: false, message: "この提案は見つかりませんでした。" });
  expect((await post("/v1/defer", { proposalId: "p1", how: "later" })).status).toBe(401);
});

it("defer is logged as later / dismiss", async () => {
  const tok = await passport();
  await login(tok);
  await defer(tok, "p1", "later");
  attentionReply = () => Response.json({ items: [item, { ...item, id: "rep:e2", title: "日報未提出 2名", suggested_actions: [{ action: "send_report_reminders", label: "リマインドを送る", params: { employee_ids: ["e2"] } }] }], total: 2 });
  await events(await post("/v1/turn", { trigger: { kind: "external_event", text: "日報" } }, tok));
  await defer(tok, "p2", "decline");
  const rows = await env.DB.prepare("SELECT proposal_id, option_label, action, result_ok FROM proposal_log WHERE tenant_id = ? ORDER BY at").bind(tenant).all<any>();
  expect(rows.results).toEqual([
    { proposal_id: "p1", option_label: "後で", action: "later", result_ok: 1 },
    { proposal_id: "p2", option_label: "断る", action: "dismiss", result_ok: 1 },
  ]);
});

it("declined records older than 30 days are dropped", async () => {
  const tok = await passport();
  await login(tok);
  const room = env.MIMO_SESSION.get(env.MIMO_SESSION.idFromName(roomName("shiftnote", tenant, "u0")));
  await runInDurableObject(room as any, async (obj: any) => {
    obj.room.store.declined = [{ kind: "old", at: Date.now() - RETENTION_MS - 1 }, { kind: "new", at: Date.now() }];
  });
  await login(tok);
  await runInDurableObject(room as any, async (_obj: any, ctx: DurableObjectState) => {
    const s: any = await ctx.storage.get("state");
    expect(s.declined.map((d: any) => d.kind)).toEqual(["new"]);
  });
});

async function seedReminderGuide(version: string) {
  await env.DB.prepare("INSERT OR REPLACE INTO guide_targets (app_id, id, page, label, description, kind, locator) VALUES ('shiftnote', 'reports.remind', 'reports', 'リマインドボタン', '', 'scope', '{\"role\":\"button\",\"name\":\"リマインド\"}')").run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO guides (app_id, id, title, phrases, steps, pages, related_action, status, verified_version, status_at, updated_at)
     VALUES ('shiftnote', 'send_reminder', '日報のリマインドを送る', '[]', ?, '["reports"]', 'send_report_reminders', 'approved', ?, 0, 0)`,
  ).bind(JSON.stringify([{ page: "reports", target: "reports.remind", say: "未提出の人の行の［リマインド］を押します", advance: "click" }]), version).run();
}

it("the guide option starts the guide without calling the app and keeps the card", async () => {
  await seedReminderGuide(manifest.version);
  const tok = await passport();
  await login(tok);
  const card = (await state(tok)).openProposals[0];
  expect(card.options.at(-1)).toEqual({ id: "p1o3", label: "自分で操作する", action: "guide" });
  const before = (await env.DB.prepare("SELECT COUNT(*) AS n FROM proposal_log WHERE tenant_id = ?").bind(tenant).first<any>()).n;
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o3" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: true, kind: "guide", open: true, guide: { id: "send_reminder", steps: [{ say: "未提出の人の行の［リマインド］を押します" }] } });
  expect(actionCalls).toEqual([]);
  expect((await state(tok)).openProposals).toHaveLength(1);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM proposal_log WHERE tenant_id = ?").bind(tenant).first<any>()).n).toBe(before);
});

it("guide option after a version change says it cannot be used now", async () => {
  await seedReminderGuide(manifest.version);
  const tok = await passport();
  await login(tok);
  manifest = { ...manifest, version: `${manifest.version}-new` };
  forgetManifest("shiftnote");
  const r = await (await post("/v1/choose", { proposalId: "p1", optionId: "p1o3" }, tok)).json<any>();
  expect(r).toMatchObject({ ok: false, kind: "guide", message: "この案内は今は使えません。", open: true });
  expect(r.guide).toBeUndefined();
  expect((await state(tok)).openProposals).toHaveLength(1);
});
