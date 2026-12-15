import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { AppError } from "../src/apps";
import { modelFor, requestParams, runLiveTurn, type AppPort } from "../src/agent-live";
import type { AgentEvent, Passport, Trigger } from "../src/contract";
import type { ModelClient } from "../src/model";
import type { ProposalStore } from "../src/proposals";
import { M } from "./fixtures";

type Block = Record<string, unknown>;
const msg = (content: Block[], stop_reason: string, model = "claude-sonnet-5-5", usage = { input_tokens: 100, output_tokens: 10 }) =>
  ({ id: "m", type: "message", role: "assistant", model, content, stop_reason, usage }) as any;
const text = (t: string) => ({ type: "text", text: t });
const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const propose = (id = "t1") =>
  use(id, "propose_actions", { proposals: [{ title: "日報未提出 1名", summary: "鈴木さん", priority: "low", options: [{ label: "リマインドを送る", action: "send_report_reminders", params: { employee_ids: ["e1"] } }] }] });

/** Replies from a script, one per call, and keeps a deep copy of every request. */
function scripted(replies: any[]) {
  const calls: any[] = [];
  const client: ModelClient = {
    async create(params, onText) {
      calls.push(structuredClone(params));
      const r = replies.shift();
      if (!r) throw new Error("script ran out");
      for (const b of r.content) if (b.type === "text") onText(b.text);
      return r;
    },
  };
  return { client, calls };
}

const app = (over: Partial<AppPort> = {}): AppPort => ({
  attention: async () => ({ items: [], total: 0 }),
  read: async () => ({ rows: [{ name: "鈴木" }], total: 1 }),
  helpSearch: async () => [],
  action: async () => ({ ok: true, message: "ok" }),
  ...over,
});

let n = 0;
async function turn(trigger: Trigger, replies: any[], opts: { session?: any; app?: AppPort; role?: string; tenant?: string } = {}) {
  const tenant = opts.tenant ?? `live${++n}`;
  const passport: Passport = { app_id: "shiftnote", tenant_id: tenant, user_id: "u0", name: "森", role: opts.role ?? "manager", exp: 2e9 };
  const session = opts.session ?? { messages: [], notes: [], store: { seq: 0, proposals: new Map() } as ProposalStore };
  const events: AgentEvent[] = [];
  const s = scripted(replies);
  await runLiveTurn({ trigger, passport, manifest: M, app: opts.app ?? app(), model: s.client, env, session, emit: (e) => events.push(e), now: () => Date.UTC(2026, 11, 15, 3), typingMs: 0 });
  return { events, calls: s.calls, session, tenant };
}
const ledger = (tenant: string) => env.DB.prepare("SELECT model, trigger FROM usage_ledger WHERE tenant_id = ?").bind(tenant).all<any>();

it("routes models by trigger and builds request params", () => {
  const routes = env.MODEL_ROUTES;
  expect(modelFor("login", routes)).toBe("claude-sonnet-5-5");
  expect(modelFor("external_event", routes)).toBe("claude-haiku-5-5");
  const s = requestParams("claude-sonnet-5-5", "SYS", [], []);
  expect(s).toMatchObject({ model: "claude-sonnet-5-5", max_tokens: 16000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", output_config: { effort: "medium" }, cache_control: { type: "ephemeral" }, system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }] });
  const h = requestParams("claude-haiku-5-5", "SYS", [], []);
  expect(h).not.toHaveProperty("fallbacks");
  expect(h).not.toHaveProperty("betas");
});

it("login: tool call, proposals, text, usage recorded", async () => {
  const r = await turn({ kind: "login", page: "dashboard" }, [msg([propose()], "tool_use"), msg([text("おはようございます、森さん。1件あります。")], "end_turn")]);
  expect(r.events.find((e) => e.type === "proposals")).toMatchObject({ proposals: [{ id: "p1", title: "日報未提出 1名" }] });
  expect(r.events.filter((e) => e.type === "text").map((e: any) => e.text).join("")).toBe("おはようございます、森さん。1件あります。");
  expect(r.events[0]).toEqual({ type: "mode", mode: "live" });
  const rows = (await ledger(r.tenant)).results;
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual({ model: "claude-sonnet-5-5", trigger: "login" });
  expect(r.calls[1].messages.at(-1).content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
  expect(r.session.messages).toHaveLength(4);
});

it("external_event on Haiku is short and leaves the history alone", async () => {
  const session = { messages: [{ role: "user", content: "a" }, { role: "assistant", content: [text("b")] }, { role: "user", content: "c" }], notes: [] as string[], store: { seq: 0, proposals: new Map() } };
  const r = await turn({ kind: "external_event", text: "伊藤さんから欠勤連絡" }, [msg([text("欠員が出ました。")], "end_turn", "claude-haiku-5-5")], { session });
  expect(r.calls[0].model).toBe("claude-haiku-5-5");
  expect(r.calls[0].messages).toHaveLength(1);
  expect(r.calls[0]).not.toHaveProperty("fallbacks");
  expect(r.calls[0].tools.map((t: any) => t.name)).toEqual(["get_attention", "propose_actions"]);
  expect(session.messages).toHaveLength(3);
  expect(session.notes).toHaveLength(1);
  expect(session.notes[0]).toContain("欠員が出ました。");
});

it("notes reach the next long turn once", async () => {
  const session = { messages: [], notes: ["欠勤連絡に反応した"], store: { seq: 0, proposals: new Map() } };
  const r = await turn({ kind: "user_message", text: "今日は？" }, [msg([text("はい。")], "end_turn")], { session });
  expect(r.calls[0].messages[0].content).toContain("[その間のできごと]");
  expect(session.notes).toEqual([]);
});

it("SILENT emits silent and no text", async () => {
  const r = await turn({ kind: "external_event", text: "x" }, [msg([text("SILENT")], "end_turn", "claude-haiku-5-5")]);
  expect(r.events.map((e) => e.type)).toEqual(["mode", "silent"]);
});

it("stops calling the model when the budget runs out mid-turn", async () => {
  const tenant = `cap${++n}`;
  await env.DB.prepare("INSERT INTO tenant_budgets VALUES ('shiftnote', ?, 1)").bind(tenant).run();
  const big = { input_tokens: 10_000, output_tokens: 0 }; // 3 yen on Sonnet
  const r = await turn({ kind: "login", page: "dashboard" }, [msg([propose()], "tool_use", "claude-sonnet-5-5", big), msg([text("never")], "end_turn")], { tenant });
  expect(r.calls).toHaveLength(1);
  expect(r.events.some((e) => e.type === "proposals")).toBe(true);
  expect(r.events.some((e) => e.type === "mode" && e.mode === "rules")).toBe(false);
});

it("falls back to rules when the budget is exhausted before the turn", async () => {
  const tenant = `cap${++n}`;
  await env.DB.prepare("INSERT INTO tenant_budgets VALUES ('shiftnote', ?, 0)").bind(tenant).run();
  const r = await turn({ kind: "user_message", text: "有給は？" }, [msg([text("never")], "end_turn")], { tenant });
  expect(r.calls).toHaveLength(0);
  expect(r.events).toContainEqual({ type: "mode", mode: "rules" });
  expect(r.events).toContainEqual({ type: "notice", text: "今月のAI利用枠を使い切りました（来月1日に戻ります）。" });
});

it("emits a budget alert only to admin roles", async () => {
  for (const [role, expected] of [["staff", false], ["manager", true]] as const) {
    const tenant = `alert${++n}`;
    await env.DB.prepare("INSERT INTO tenant_budgets VALUES ('shiftnote', ?, 10)").bind(tenant).run();
    const r = await turn({ kind: "user_message", text: "?" }, [msg([text("はい。")], "end_turn", "claude-sonnet-5-5", { input_tokens: 30_000, output_tokens: 0 })], { role, tenant });
    expect(r.events.some((e) => e.type === "budget" && e.level === 80 && e.upgradeUrl === M.budget_upgrade_url)).toBe(expected);
  }
});

it("a non-admin does not use up the admin's alert", async () => {
  const tenant = `alert${++n}`;
  await env.DB.prepare("INSERT INTO tenant_budgets VALUES ('shiftnote', ?, 10)").bind(tenant).run();
  await turn({ kind: "user_message", text: "?" }, [msg([text("はい。")], "end_turn", "claude-sonnet-5-5", { input_tokens: 30_000, output_tokens: 0 })], { role: "staff", tenant });
  const r = await turn({ kind: "user_message", text: "?" }, [msg([text("はい。")], "end_turn")], { role: "manager", tenant });
  expect(r.events.some((e) => e.type === "budget")).toBe(true);
});

it("returns app errors to the model as tool errors", async () => {
  const failing = app({ read: async () => { throw new AppError(500, "app returned 500"); } });
  const r = await turn({ kind: "user_message", text: "シフトは？" }, [msg([use("r1", "get_shifts", {})], "tool_use"), msg([text("取得できませんでした。")], "end_turn")], { app: failing });
  const result = r.calls[1].messages.at(-1).content[0];
  expect(result).toMatchObject({ type: "tool_result", tool_use_id: "r1", is_error: true });
});

it("rejects invalid proposals back to the model", async () => {
  const bad = use("t9", "propose_actions", { proposals: [{ title: "x", summary: "y", priority: "low", options: [{ label: "消す", action: "delete_all" }] }] });
  const r = await turn({ kind: "login", page: "dashboard" }, [msg([bad], "tool_use"), msg([text("ok")], "end_turn")]);
  expect(r.calls[1].messages.at(-1).content[0]).toMatchObject({ tool_use_id: "t9", is_error: true });
  expect(r.events.some((e) => e.type === "proposals")).toBe(false);
});

it("redacts user text and tool results before they enter the history", async () => {
  const leaky = app({ read: async () => ({ rows: [{ tel: "090-1111-2222" }], total: 1 }) });
  const r = await turn({ kind: "user_message", text: "090-1234-5678 に電話して" }, [msg([use("r1", "get_shifts", {})], "tool_use"), msg([text("できません。")], "end_turn")], { app: leaky });
  const history = JSON.stringify(r.session.messages);
  expect(history).not.toContain("090-1234-5678");
  expect(history).not.toContain("090-1111-2222");
  expect(r.session.messages[0].content).toContain("*** に電話して");
});

it("login resets the history", async () => {
  const session = { messages: Array.from({ length: 5 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" })), notes: ["old"], store: { seq: 0, proposals: new Map() } };
  const r = await turn({ kind: "login", page: "dashboard" }, [msg([text("おはようございます。")], "end_turn")], { session });
  expect(r.calls[0].messages).toHaveLength(1);
  expect(r.calls[0].messages[0].content).not.toContain("old");
});

it("starts a fresh history when it grows past 100,000 characters", async () => {
  const session = { messages: [{ role: "user", content: "x".repeat(100_001) }, { role: "assistant", content: [text("y")] }], notes: [], store: { seq: 0, proposals: new Map() } };
  const r = await turn({ kind: "user_message", text: "?" }, [msg([text("はい。")], "end_turn")], { session });
  expect(r.calls[0].messages).toHaveLength(1);
});

it("a refusal says so and leaves no trace in the history", async () => {
  const session = { messages: [], notes: [], store: { seq: 0, proposals: new Map() } };
  const r = await turn({ kind: "user_message", text: "?" }, [msg([], "refusal")], { session });
  expect(r.events.filter((e) => e.type === "text").map((e: any) => e.text).join("")).toBe("すみません、この内容にはお答えできません。");
  expect(session.messages).toHaveLength(0);
});

it("an API error rolls the history back and is thrown", async () => {
  const session = { messages: [{ role: "user", content: "a" }, { role: "assistant", content: [text("b")] }], notes: [], store: { seq: 0, proposals: new Map() } };
  const failing: ModelClient = { create: async () => { throw Object.assign(new Error("overloaded"), { status: 529 }); } };
  await expect(
    runLiveTurn({ trigger: { kind: "user_message", text: "?" }, passport: { app_id: "shiftnote", tenant_id: "err", user_id: "u0", name: "森", role: "manager", exp: 2e9 }, manifest: M, app: app(), model: failing, env, session, emit: () => {}, now: () => Date.now(), typingMs: 0 }),
  ).rejects.toThrow("overloaded");
  expect(session.messages).toHaveLength(2);
});
