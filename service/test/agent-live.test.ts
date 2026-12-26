import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { AppError } from "../src/apps";
import { modelFor, requestParams, runLiveTurn, runLiveWithFallback, type AppPort } from "../src/agent-live";
import { anthropicDriver, openaiDriver, type OpenAIClient, type OpenAIResponse } from "../src/drivers";
import type { AgentEvent, Manifest, Passport, Trigger, View } from "../src/contract";
import type { ModelClient } from "../src/model";
import { declineProposal, factsKey, type ProposalStore } from "../src/proposals";
import { GUIDES as set, GUIDES_WITH_RUNS, M, M_RUN } from "./fixtures";
import type { GuideSet } from "../src/guides";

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
async function turn(trigger: Trigger, replies: any[], opts: { session?: any; app?: AppPort; role?: string; tenant?: string; view?: View; guides?: GuideSet; manifest?: Manifest } = {}) {
  const tenant = opts.tenant ?? `live${++n}`;
  const passport: Passport = { app_id: "shiftnote", tenant_id: tenant, user_id: "u0", name: "森", role: opts.role ?? "manager", exp: 2e9 };
  const session = opts.session ?? { messages: [], notes: [], store: { seq: 0, proposals: new Map() } as ProposalStore };
  const events: AgentEvent[] = [];
  const s = scripted(replies);
  await runLiveTurn({ trigger, passport, manifest: opts.manifest ?? M, app: opts.app ?? app(), driver: anthropicDriver(s.client), env, session, emit: (e) => events.push(e), now: () => Date.UTC(2026, 11, 15, 3), typingMs: 0, view: opts.view, guides: opts.guides });
  return { events, calls: s.calls, session, tenant };
}

// ---------- the same loop on OpenAI ----------
const OPENAI_ROUTES = JSON.stringify({ login: "gpt-6.1-terra", user_message: "gpt-6.1-terra", external_event: "gpt-6-luna", action_result: "gpt-6-luna" });
const oaReply = (output: any[], model = "gpt-6.1-terra"): OpenAIResponse => ({ model, status: "completed", output, usage: { input_tokens: 100, output_tokens: 10 } });
const oaText = (t: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: t }] });
const oaCall = (call_id: string, name: string, args: unknown) => ({ type: "function_call", call_id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) });

async function openaiTurn(trigger: Trigger, replies: OpenAIResponse[], opts: { session?: any; app?: AppPort } = {}) {
  const tenant = `oa${++n}`;
  const passport: Passport = { app_id: "shiftnote", tenant_id: tenant, user_id: "u0", name: "森", role: "manager", exp: 2e9 };
  const session = opts.session ?? { messages: [], notes: [], store: { seq: 0, proposals: new Map() } as ProposalStore };
  const events: AgentEvent[] = [];
  const calls: any[] = [];
  const client: OpenAIClient = {
    async create(body, onText) {
      calls.push(structuredClone(body));
      const r = replies.shift();
      if (!r) throw new Error("script ran out");
      for (const o of r.output) if (o.type === "message") for (const c of o.content) if (c.type === "output_text") onText(c.text);
      return r;
    },
  };
  await runLiveTurn({ trigger, passport, manifest: M, app: opts.app ?? app(), driver: openaiDriver(client), routes: OPENAI_ROUTES, env, session, emit: (e) => events.push(e), now: () => Date.UTC(2026, 11, 15, 3), typingMs: 0 });
  return { events, calls, session, tenant };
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

it("tells the model which screen is open, from the manifest's pages", async () => {
  const r = await turn({ kind: "user_message", text: "この画面の使い方は？" }, [msg([text("はい。")], "end_turn")], { view: { page: "シフト" } });
  expect(r.calls[0].messages[0].content).toContain("[表示中の画面] シフト（shifts）");
  const login = await turn({ kind: "login", page: "日報" }, [msg([text("おはようございます。")], "end_turn")]);
  expect(login.calls[0].messages[0].content).toContain("[表示中の画面] 日報（reports）");
});

it("answers a request with a button that runs nothing until it is pressed", async () => {
  let ran = 0;
  const r = await turn(
    { kind: "user_message", text: "鈴木さんに日報の催促をして" },
    [msg([propose()], "tool_use"), msg([text("鈴木さんにリマインドを送りますか？下のボタンで実行します。")], "end_turn")],
    { app: app({ action: async () => (ran++, { ok: true, message: "ok" }) }) },
  );
  // A request gets the full toolset: reads to look up who, and propose_actions for the button.
  expect(r.calls[0].tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["get_attention", "propose_actions", ...M.reads.map((x) => x.name)]));
  const shown = r.events.find((e) => e.type === "proposals") as any;
  expect(shown.proposals[0].options[0].label).toBe("リマインドを送る");
  expect(ran).toBe(0);
});

it("runs the same turn on OpenAI: function calls, cards, results back by call_id, usage priced", async () => {
  const propose = oaCall("call_1", "propose_actions", { proposals: [{ title: "日報未提出 1名", summary: "鈴木さん", priority: "low", options: [{ label: "リマインドを送る", action: "send_report_reminders", params: { employee_ids: ["e1"] } }] }] });
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "enc", summary: [] };
  const r = await openaiTurn({ kind: "login", page: "dashboard" }, [oaReply([reasoning, propose]), oaReply([oaText("おはようございます、森さん。1件あります。")])]);
  expect(r.events.find((e) => e.type === "proposals")).toMatchObject({ proposals: [{ title: "日報未提出 1名" }] });
  expect(r.events.filter((e) => e.type === "text").map((e: any) => e.text).join("")).toBe("おはようございます、森さん。1件あります。");
  expect(r.calls[0].model).toBe("gpt-6.1-terra");
  expect(r.calls[0].instructions).toContain("ミモ");
  // The second call carries the first reply's items (reasoning included) and the result for call_1.
  expect(r.calls[1].input.slice(1, 3)).toEqual([reasoning, propose]);
  expect(r.calls[1].input[3]).toMatchObject({ type: "function_call_output", call_id: "call_1" });
  expect(r.session.provider).toBe("openai");
  const rows = (await ledger(r.tenant)).results;
  expect(rows).toEqual([{ model: "gpt-6.1-terra", trigger: "login" }, { model: "gpt-6.1-terra", trigger: "login" }]);
});

it("short OpenAI calls run on Luna with only the attention and card tools", async () => {
  const r = await openaiTurn({ kind: "external_event", text: "伊藤さんから欠勤連絡" }, [oaReply([oaText("欠員が出ました。")], "gpt-6-luna")]);
  expect(r.calls[0].model).toBe("gpt-6-luna");
  expect(r.calls[0].tools.map((t: any) => t.name)).toEqual(["get_attention", "propose_actions"]);
});

it("starts the history over when the provider changes", async () => {
  const session = { provider: "anthropic", messages: [{ role: "user", content: "a" }, { role: "assistant", content: [text("b")] }], notes: [], store: { seq: 0, proposals: new Map() } };
  const r = await openaiTurn({ kind: "user_message", text: "今日は？" }, [oaReply([oaText("はい。")])], { session });
  expect(r.calls[0].input).toHaveLength(1);
  expect(session.provider).toBe("openai");
  expect(session.messages).toHaveLength(2);
});

it("does not run a tool whose arguments are not valid JSON", async () => {
  let reads = 0;
  const r = await openaiTurn(
    { kind: "user_message", text: "明日のシフトは？" },
    [oaReply([oaCall("call_9", "get_shifts", '{"date":')]), oaReply([oaText("すみません。")])],
    { app: app({ read: async () => (reads++, { rows: [], total: 0 }) }) },
  );
  expect(reads).toBe(0);
  expect(r.calls[1].input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_9" });
  expect(r.calls[1].input.at(-1).output).toContain("エラー");
});

it("SILENT emits silent and no text", async () => {
  const r = await turn({ kind: "external_event", text: "x" }, [msg([text("SILENT")], "end_turn", "claude-haiku-5-5")]);
  expect(r.events.map((e) => e.type)).toEqual(["mode", "silent"]);
});

/** An account with its own allowance / cap (credits), and optionally credits bought. */
async function account(tenant: string, cols: { allowance?: number; cap?: number }, bought = 0) {
  await env.DB.prepare("INSERT INTO accounts (app_id, tenant_id, allowance, cap, created_month) VALUES ('shiftnote', ?, ?, ?, '2026-12')")
    .bind(tenant, cols.allowance ?? null, cols.cap ?? null)
    .run();
  if (bought) await env.DB.prepare("INSERT INTO credit_entries (at, app_id, tenant_id, kind, credits, ref_id, actor) VALUES (0, 'shiftnote', ?, 'purchase', ?, 'p', 'service')").bind(tenant, bought).run();
}

it("stops calling the model when the credits run out mid-turn", async () => {
  const tenant = `cap${++n}`;
  await account(tenant, { allowance: 1 });
  const big = { input_tokens: 10_000, output_tokens: 0 }; // 3 yen on Sonnet
  const r = await turn({ kind: "login", page: "dashboard" }, [msg([propose()], "tool_use", "claude-sonnet-5-5", big), msg([text("never")], "end_turn")], { tenant });
  expect(r.calls).toHaveLength(1);
  expect(r.events.some((e) => e.type === "proposals")).toBe(true);
  expect(r.events.some((e) => e.type === "mode" && e.mode === "rules")).toBe(false);
});

it("a turn stopped mid-way by the cap says so", async () => {
  const tenant = `cap${++n}`;
  await account(tenant, { cap: 1 }, 1000);
  const big = { input_tokens: 10_000, output_tokens: 0 };
  const r = await turn({ kind: "login", page: "dashboard" }, [msg([text("まず")], "pause_turn", "claude-sonnet-5-5", big), msg([text("never")], "end_turn")], { tenant });
  expect(r.calls).toHaveLength(1);
  expect(r.events).toContainEqual({ type: "notice", text: "今月のAIの上限に達しました（来月1日に戻ります）。" });
});

it("falls back to rules when the credits are used up before the turn", async () => {
  const tenant = `cap${++n}`;
  await account(tenant, { allowance: 0 });
  const r = await turn({ kind: "user_message", text: "有給は？" }, [msg([text("never")], "end_turn")], { tenant });
  expect(r.calls).toHaveLength(0);
  expect(r.events).toContainEqual({ type: "mode", mode: "rules" });
  expect(r.events).toContainEqual({ type: "notice", text: "AIのクレジットがなくなりました（込み分は来月1日に戻ります）。" });
});

it("falls back to rules with the cap notice when the cap is reached", async () => {
  const tenant = `cap${++n}`;
  await account(tenant, { cap: 0 }, 1000);
  const r = await turn({ kind: "user_message", text: "有給は？" }, [msg([text("never")], "end_turn")], { tenant });
  expect(r.calls).toHaveLength(0);
  expect(r.events).toContainEqual({ type: "notice", text: "今月のAIの上限に達しました（来月1日に戻ります）。" });
});

it("emits a budget alert only to admin roles", async () => {
  for (const [role, expected] of [["staff", false], ["manager", true]] as const) {
    const tenant = `alert${++n}`;
    await account(tenant, { allowance: 20 }); // the call costs 18 credits: 90% of the allowance
    const r = await turn({ kind: "user_message", text: "?" }, [msg([text("はい。")], "end_turn", "claude-sonnet-5-5", { input_tokens: 30_000, output_tokens: 0 })], { role, tenant });
    expect(r.events.some((e) => e.type === "budget" && e.kind === "allowance_80" && e.upgradeUrl === M.budget_upgrade_url)).toBe(expected);
  }
});

it("a non-admin does not use up the admin's alert", async () => {
  const tenant = `alert${++n}`;
  await account(tenant, { allowance: 20 });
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
    runLiveTurn({ trigger: { kind: "user_message", text: "?" }, passport: { app_id: "shiftnote", tenant_id: "err", user_id: "u0", name: "森", role: "manager", exp: 2e9 }, manifest: M, app: app(), driver: anthropicDriver(failing), env, session, emit: () => {}, now: () => Date.now(), typingMs: 0 }),
  ).rejects.toThrow("overloaded");
  expect(session.messages).toHaveLength(2);
});


// --- the decision between live and rules (session.ts calls this) ---
async function guarded(trigger: Trigger, model: ModelClient, opts: { manifest?: () => Promise<any> } = {}) {
  const passport: Passport = { app_id: "shiftnote", tenant_id: `fb${++n}`, user_id: "u0", name: "森", role: "manager", exp: 2e9 };
  const session = { messages: [], notes: [], store: { seq: 0, proposals: new Map() } as ProposalStore };
  const events: AgentEvent[] = [];
  let rulesRan = 0;
  await runLiveWithFallback({
    trigger, passport, manifest: opts.manifest ?? (async () => M), app: app(), driver: anthropicDriver(model), env, session, emit: (e) => events.push(e), now: () => Date.UTC(2026, 11, 15, 3), typingMs: 0,
    rules: async () => void rulesRan++,
  });
  const said = events.filter((e) => e.type === "text").map((e: any) => e.text).join("");
  const notices = events.filter((e) => e.type === "notice").map((e: any) => e.text);
  return { events, said, notices, rulesRan };
}

it("falls back to rules when the AI fails before saying anything", async () => {
  const r = await guarded({ kind: "login", page: "dashboard" }, { create: async () => { throw Object.assign(new Error("overloaded"), { status: 529 }); } });
  expect(r.notices).toEqual(["AIに接続できなかったため、簡易モードで応答しています。"]);
  expect(r.rulesRan).toBe(1);
});

it("after the AI has spoken, an error ends the turn with a notice instead of a second greeting", async () => {
  let calls = 0;
  const model: ModelClient = {
    async create(_p, onText) {
      calls++;
      onText("おはようございます、森さん。");
      throw new Error("stream dropped");
    },
  };
  const r = await guarded({ kind: "login", page: "dashboard" }, model);
  expect(calls).toBe(1); // no retry once text was shown: a retry would print it twice
  expect(r.said).toBe("おはようございます、森さん。");
  expect(r.notices).toEqual(["AIとの接続が途中で切れました。もう一度お試しください。"]);
  expect(r.rulesRan).toBe(0);
});

it("an app that cannot be reached is not reported as an AI failure", async () => {
  const r = await guarded({ kind: "login", page: "dashboard" }, scripted([]).client, { manifest: async () => { throw new AppError(502, "app unreachable"); } });
  expect(r.notices).toEqual(["アプリに接続できなかったため、いまは応答できません。少し待ってからもう一度お試しください。"]);
  expect(r.rulesRan).toBe(0);
});

it("redacts every trigger text before it reaches the model", async () => {
  const ev = await turn({ kind: "external_event", text: "高橋さん（090-1234-5678）から欠勤連絡" }, [msg([text("SILENT")], "end_turn", "claude-haiku-5-5")]);
  const ar = await turn({ kind: "action_result", proposalTitle: "連絡先 03-1234-5678", optionLabel: "送る", result: "a@b.example.com に送りました" }, [msg([text("SILENT")], "end_turn", "claude-haiku-5-5")]);
  for (const r of [ev, ar]) {
    const sent = JSON.stringify(r.calls[0].messages);
    expect(sent).toContain("***");
    expect(sent).not.toMatch(/090-1234|03-1234|a@b\.example/);
  }
});

it("a short (Haiku) call is told how many items need attention (design 8.2)", async () => {
  const r = await turn({ kind: "external_event", text: "欠勤連絡" }, [msg([text("SILENT")], "end_turn", "claude-haiku-5-5")], {
    app: app({ attention: async () => ({ items: [], total: 3 }) }),
  });
  expect(JSON.stringify(r.calls[0].messages)).toContain("[対応が必要なこと] 3件");
});

it("the no-credits fallback points to the app's help center when the manifest names one", async () => {
  const tenant = `helpurl${++n}`;
  await account(tenant, { allowance: 0 });
  const passport: Passport = { app_id: "shiftnote", tenant_id: tenant, user_id: "u0", name: "森", role: "manager", exp: 2e9 };
  const events: AgentEvent[] = [];
  await runLiveTurn({
    trigger: { kind: "user_message", text: "使い方は？" }, passport, manifest: { ...M, help_url: "https://help.test/shiftnote" }, app: app(), driver: anthropicDriver(scripted([]).client), env,
    session: { messages: [], notes: [], store: { seq: 0, proposals: new Map() } }, emit: (e) => events.push(e), now: () => Date.UTC(2026, 11, 15, 3), typingMs: 0,
  });
  const said = events.filter((e) => e.type === "text").map((e: any) => e.text).join("");
  expect(said).toContain("AIのクレジットがなくなったため、質問にはお答えできません。");
  expect(said).toContain("https://help.test/shiftnote");
});

it("a duplicate proposal is not sent again; the AI is told it is already shown", async () => {
  const session = { messages: [], notes: [], store: { seq: 0, proposals: new Map() } as ProposalStore };
  await turn({ kind: "login", page: "dashboard" }, [msg([propose()], "tool_use"), msg([text("1件あります。")], "end_turn")], { session });
  const r = await turn({ kind: "user_message", text: "日報は？" }, [msg([propose("t2")], "tool_use"), msg([text("はい。")], "end_turn")], { session });
  expect(r.events.filter((e) => e.type === "proposals")).toEqual([]);
  const res = r.calls[1].messages.at(-1).content[0];
  expect(res).toMatchObject({ type: "tool_result", tool_use_id: "t2" });
  expect(JSON.stringify(res)).toContain("すでに出ています");
  expect(JSON.stringify(res)).toContain("日報未提出 1名");
  expect(res.is_error ?? false).toBe(false);
});

it("after a dismiss, the user's own request gets the card again", async () => {
  const session = { messages: [], notes: [], store: { seq: 0, proposals: new Map(), logins: 1 } as ProposalStore };
  const withId = (id: string) => use(id, "propose_actions", { proposals: [{ title: "日報未提出 1名", summary: "鈴木さん", priority: "low", source_id: "rep:e1", options: [{ label: "リマインドを送る", action: "send_report_reminders", params: { employee_ids: ["e1"] } }] }] });
  await turn({ kind: "login", page: "dashboard" }, [msg([withId("t1")], "tool_use"), msg([text("1件あります。")], "end_turn")], { session });
  declineProposal(session.store, session.store.proposals.get("p1")!, undefined, Date.now());
  const ev = await turn({ kind: "external_event", text: "日報の締め切り" }, [msg([withId("t2")], "tool_use", "claude-haiku-5-5"), msg([text("SILENT")], "end_turn", "claude-haiku-5-5")], { session });
  expect(ev.events.filter((e) => e.type === "proposals")).toEqual([]);
  const asked = await turn({ kind: "user_message", text: "やっぱりリマインドしたい" }, [msg([withId("t3")], "tool_use"), msg([text("こちらです。")], "end_turn")], { session });
  expect(asked.events.find((e) => e.type === "proposals")).toMatchObject({ proposals: [{ title: "日報未提出 1名" }] });
});

it("start_guide sends the guide to the widget and tells the AI to stop explaining", async () => {
  const r = await turn({ kind: "user_message", text: "打刻修正はどこで承認しますか" },
    [msg([text("一緒にやりましょう。"), use("g1", "start_guide", { guide_id: "approve_corrections" })], "tool_use"), msg([], "end_turn")], { guides: set });
  expect(r.events.find((e) => e.type === "guide")).toMatchObject({ guide: { id: "approve_corrections", title: "打刻修正を承認する", steps: [{ say: "承認したい行の［承認］を押します" }, { advance: "next" }] } });
  expect(JSON.stringify(r.calls[1].messages.at(-1))).toContain("案内を始めました（打刻修正を承認する）");
  expect(r.calls[0].system.map((b: any) => b.text).join("")).toContain("# 画面の案内（start_guide に使う）");
});

it("start_guide on a careful operation opens the guide with why Mimo only shows where: the chat closes as it starts", async () => {
  const start = async (guide_id: string) =>
    (await turn({ kind: "user_message", text: "お知らせを消したい" }, [msg([use("g1", "start_guide", { guide_id })], "tool_use"), msg([], "end_turn")], { guides: GUIDES_WITH_RUNS, manifest: M_RUN }))
      .events.find((e) => e.type === "guide");
  expect(await start("delete_notice")).toMatchObject({ guide: { id: "delete_notice", lead: "大切な操作のため、場所のご案内だけします。" } });
  expect(await start("approve_corrections")).not.toHaveProperty("guide.lead");
});

it("refuses an unknown guide or a target outside the offered guides", async () => {
  const r = await turn({ kind: "user_message", text: "案内して" },
    [msg([use("g1", "start_guide", { guide_id: "nope" }), use("g2", "point_at", { target_id: "x.y" })], "tool_use"), msg([text("すみません。")], "end_turn")], { guides: set });
  const content = r.calls[1].messages.at(-1).content;
  expect(content[0]).toMatchObject({ tool_use_id: "g1", is_error: true });
  expect(content[1]).toMatchObject({ tool_use_id: "g2", is_error: true });
  expect(r.events.filter((e) => e.type === "guide")).toEqual([]);
});

it("point_at sends a one-step guide marked point; find_place returns matching places", async () => {
  const r = await turn({ kind: "user_message", text: "従業員はどこで探せますか" },
    [msg([use("f1", "find_place", { query: "承認" })], "tool_use"),
     msg([use("p1", "point_at", { target_id: "employees.search", say: "ここで探せます" })], "tool_use"),
     msg([text("こちらです。")], "end_turn")], { guides: set });
  expect(JSON.stringify(r.calls[1].messages.at(-1))).toContain("attendance.approve");
  expect(r.events.find((e) => e.type === "guide")).toEqual({
    type: "guide",
    guide: { id: "", title: "従業員の検索欄", point: true, steps: [{ page: { id: "employees", name: "従業員" }, target: { id: "employees.search", label: "従業員の検索欄", kind: "one", locator: { role: "textbox", name: "従業員を検索" } }, say: "ここで探せます", advance: "next" }] },
  });
  expect(JSON.stringify(r.calls[2].messages.at(-1))).toContain("従業員の検索欄を指しました。");
});

it("find_place says so when nothing matches", async () => {
  const r = await turn({ kind: "user_message", text: "天気は" },
    [msg([use("f1", "find_place", { query: "天気" })], "tool_use"), msg([text("分かりません。")], "end_turn")], { guides: set });
  expect(JSON.stringify(r.calls[1].messages.at(-1))).toContain("見つかりませんでした。");
});

it("runLiveWithFallback reads the guides for the manifest and hands them to the turn", async () => {
  const events: AgentEvent[] = [];
  const s = scripted([msg([use("g1", "start_guide", { guide_id: "search_employee" })], "tool_use"), msg([], "end_turn")]);
  const passport: Passport = { app_id: "shiftnote", tenant_id: `live${++n}`, user_id: "u0", name: "森", role: "manager", exp: 2e9 };
  let seen: unknown;
  await runLiveWithFallback({
    trigger: { kind: "user_message", text: "スタッフを見つけたい" }, passport, manifest: async () => M, app: app(), driver: anthropicDriver(s.client), env,
    session: { messages: [], notes: [], store: { seq: 0, proposals: new Map() } as ProposalStore }, emit: (e) => events.push(e), now: () => Date.UTC(2026, 11, 15, 3), typingMs: 0,
    guides: async (m) => ((seen = m), set), rules: async () => {},
  });
  expect(seen).toBe(M);
  expect(events.find((e) => e.type === "guide")).toMatchObject({ guide: { id: "search_employee" } });
});

// ---------- 「後で」「断る」 and reply buttons ----------
const ask = { kind: "user_message", text: "承認したい" } as Trigger;
it("suggest_replies shows reply buttons", async () => {
  const r = await turn(ask, [msg([text("どの申請ですか？"), use("r1", "suggest_replies", { replies: ["Aさんの申請", " 全部見せて "] })], "tool_use"), msg([], "end_turn")]);
  expect(r.events).toContainEqual({ type: "replies", replies: ["Aさんの申請", "全部見せて"] });
  expect(r.calls[1].messages.at(-1).content[0]).toMatchObject({ tool_use_id: "r1", content: "答えの候補を表示しました（Aさんの申請、全部見せて）。ユーザーの返事を待っています。" });
});
it("suggest_replies refuses one reply, five replies, a blank one, or one over 20 characters", async () => {
  for (const replies of [["一つ"], ["a", "b", "c", "d", "e"], ["a", "  "], ["a", "あ".repeat(21)], "a,b"]) {
    const r = await turn(ask, [msg([use("r1", "suggest_replies", { replies })], "tool_use"), msg([], "end_turn")]);
    expect(r.events.some((e) => e.type === "replies")).toBe(false);
    expect(r.calls[1].messages.at(-1).content[0]).toMatchObject({ tool_use_id: "r1", is_error: true });
  }
});
it("reply buttons are masked", async () => {
  const r = await turn(ask, [msg([use("r1", "suggest_replies", { replies: ["090-1234-5678", "やめる"] })], "tool_use"), msg([], "end_turn")]);
  const e = r.events.find((x) => x.type === "replies") as any;
  expect(e.replies[0]).not.toContain("090-1234-5678");
  expect(e.replies[1]).toBe("やめる");
});
it("get_attention leaves out declined and snoozed items", async () => {
  const items = [
    { id: "rep:e1", kind: "reports", priority: "low" as const, title: "日報未提出 1名", facts: "鈴木さん", suggested_actions: [] },
    { id: "rep:e2", kind: "reports", priority: "low" as const, title: "日報未提出 2名", facts: "佐藤さん", suggested_actions: [] },
  ];
  const store: ProposalStore = { seq: 1, proposals: new Map([["p1", { id: "p1", title: "t", summary: "s", priority: "low", options: [], status: "open", createdAt: 0, kind: "rep:e2", snoozedUntil: 2e13 }]]), declined: [{ kind: "rep:e1", facts: factsKey("鈴木さん"), at: 0 }] };
  const session = { messages: [], notes: [], store };
  const r = await turn(ask, [msg([use("a1", "get_attention", {})], "tool_use"), msg([], "end_turn")], { session, app: app({ attention: async () => ({ items, total: 2 }) }) });
  const content = r.calls[1].messages.at(-1).content[0].content;
  expect(JSON.parse(content)).toEqual({ items: [], total: 0 });
});

// ---------- plan cards and wishes ----------

const NOV = { from: "2026-11-01", to: "2026-11-30" };
const done = () => msg([text("よろしければボタンを押してください。")], "end_turn");
/** One user turn in which the model calls the tool once. */
const callOnce = (name: string, input: unknown, opts: Parameters<typeof turn>[2] = {}) =>
  turn({ kind: "user_message", text: "先月の日報をCSVで" }, [msg([use("t1", name, input)], "tool_use"), done()], { guides: GUIDES_WITH_RUNS, manifest: M_RUN, ...opts });
const toolResult = (r: Awaited<ReturnType<typeof turn>>) => r.calls[1].messages.at(-1).content[0];

it("propose_run shows a card, keeps the plan and calls no app", async () => {
  const used: string[] = [];
  const spy = app({ action: async (n) => (used.push(n), { ok: true, message: "" }), read: async (n) => (used.push(n), { rows: [], total: 0 }), attention: async () => (used.push("attention"), { items: [], total: 0 }) });
  const r = await callOnce("propose_run", { guide_id: "export_reports", values: NOV }, { app: spy });
  expect(r.events.filter((e) => e.type === "plan")).toEqual([
    {
      type: "plan",
      plan: {
        id: "r1", title: "日報を CSV で書き出す",
        lines: ["日報の画面を開く", "期間のはじめを「2026年11月1日」にする", "期間のおわりを「2026年11月30日」にする", "［CSV を書き出す］を押す"],
        notes: ["部署: 画面の初めの値のまま"], effect: "データは変わりません。",
      },
    },
  ]);
  expect(r.session.store.plan).toMatchObject({ id: "r1", guide_id: "export_reports", version: M_RUN.version, effect: "view", values: NOV, user_fills: [], status: "open", createdAt: Date.UTC(2026, 11, 15, 3) });
  expect(r.session.store.plan.run_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(toolResult(r)).toMatchObject({ content: "計画カードを表示しました（日報を CSV で書き出す）。まだ何も実行していません。ユーザーの選択を待っています。" });
  expect(toolResult(r).is_error ?? false).toBe(false);
  expect(used).toEqual([]);
});

it("a second plan replaces the first; a wrong one leaves it alone", async () => {
  const first = await callOnce("propose_run", { guide_id: "export_reports", values: NOV });
  const id = first.session.store.plan.run_id;
  const wrong = await callOnce("propose_run", { guide_id: "export_reports", values: { from: "2026-10-01" } }, { session: first.session });
  expect(wrong.events.some((e) => e.type === "plan")).toBe(false);
  expect(first.session.store.plan.run_id).toBe(id);
  await callOnce("propose_run", { guide_id: "create_notice", values: { title: "年末", body: "休みます" } }, { session: first.session });
  expect(first.session.store.plan).toMatchObject({ id: "r2", guide_id: "create_notice" });
  expect(first.session.store.plan.run_id).not.toBe(id);
});

it("propose_run says what is missing instead of showing a card", async () => {
  const r = await callOnce("propose_run", { guide_id: "export_reports", values: { from: "2026-11-01" } });
  expect(toolResult(r)).toMatchObject({ is_error: true, content: "必須の条件「期間のおわり」がありません。利用者に聞くか、user_fills に入れてください。" });
  expect(r.events.some((e) => e.type === "plan")).toBe(false);
  expect(r.session.store.plan).toBeUndefined();
});

it("tells the model which fields the user fills in, also when a contact detail was among the values", async () => {
  const r = await callOnce("propose_run", { guide_id: "create_notice", values: { title: "連絡先", body: "090-1234-5678 まで" } });
  expect(toolResult(r).content).toBe("計画カードを表示しました（お知らせを作る）。まだ何も実行していません。「本文」は利用者が画面で入れます。ユーザーの選択を待っています。");
  expect(JSON.stringify([r.events, r.session.store.plan])).not.toContain("090-1234");
});

it("propose_run on a guide without a run is refused", async () => {
  for (const guide_id of ["delete_notice", "nothing", undefined]) {
    const r = await callOnce("propose_run", { guide_id, values: {} });
    expect(toolResult(r)).toMatchObject({ is_error: true, content: "guide_id は「代わりに操作できる手順」にある id にしてください。" });
    expect(r.session.store.plan).toBeUndefined();
  }
});

it("propose_request masks contact details before showing them, and sends nothing yet", async () => {
  const r = await callOnce("propose_request", { wish: "会計ソフトとつなぎたい", purpose: "経理（03-1234-5678）の入力を減らしたい" });
  expect(r.events.filter((e) => e.type === "wish")).toEqual([{ type: "wish", wish: { id: "q1", wish: "会計ソフトとつなぎたい", purpose: "経理（***）の入力を減らしたい" } }]);
  expect(r.session.store.wish).toEqual({ id: "q1", wish: "会計ソフトとつなぎたい", purpose: "経理（***）の入力を減らしたい", createdAt: Date.UTC(2026, 11, 15, 3) });
  expect(toolResult(r)).toMatchObject({ content: "要望のカードを表示しました。ユーザーの選択を待っています。" });
  expect(toolResult(r).is_error ?? false).toBe(false);
});

it("propose_request works in an app without guides, and refuses blank or long texts", async () => {
  const plain = await callOnce("propose_request", { wish: "PDF にしたい", purpose: "本部に送る" }, { guides: undefined, manifest: M });
  expect(plain.events.some((e) => e.type === "wish")).toBe(true);
  for (const input of [{ wish: "PDF にしたい" }, { wish: " ", purpose: "x" }, { wish: "あ".repeat(201), purpose: "x" }]) {
    const r = await callOnce("propose_request", input);
    expect(toolResult(r)).toMatchObject({ is_error: true, content: "wish（やりたいこと）と purpose（何のためか）は、それぞれ1〜200文字の文にしてください。" });
  }
});

it("a short call cannot show either card", async () => {
  for (const name of ["propose_run", "propose_request"]) {
    const r = await turn({ kind: "external_event", text: "x" }, [msg([use("t1", name, { guide_id: "export_reports", values: NOV, wish: "a", purpose: "b" })], "tool_use", "claude-haiku-5-5"), msg([text("はい。")], "end_turn", "claude-haiku-5-5")], { guides: GUIDES_WITH_RUNS, manifest: M_RUN });
    expect(r.calls[1].messages.at(-1).content[0]).toMatchObject({ is_error: true, content: `不明なツール: ${name}` });
  }
});

it("after a card is on screen, an AI error ends the turn with a notice instead of a second answer", async () => {
  for (const [name, input] of [["propose_run", { guide_id: "export_reports", values: NOV }], ["propose_request", { wish: "a", purpose: "b" }]] as const) {
    const events: AgentEvent[] = [];
    let rules = 0;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await runLiveWithFallback({
      trigger: { kind: "user_message", text: "x" }, passport: { app_id: "shiftnote", tenant_id: `cut-${name}`, user_id: "u0", name: "森", role: "manager", exp: 2e9 },
      app: app(), driver: anthropicDriver(scripted([msg([use("t1", name, input)], "tool_use")]).client), env,
      session: { messages: [], notes: [], store: { seq: 0, proposals: new Map() } }, emit: (e) => events.push(e), now: () => Date.UTC(2026, 11, 15, 3), typingMs: 0,
      manifest: async () => M_RUN, rules: async () => void rules++, guides: async () => GUIDES_WITH_RUNS,
    });
    err.mockRestore();
    expect(events.at(-1)).toEqual({ type: "notice", text: "AIとの接続が途中で切れました。もう一度お試しください。" });
    expect(rules).toBe(0);
  }
});
