// One trigger handled by the model: tools to look things up, propose_actions for
// cards, a short reply (or SILENT). Changes from the prototype's liveLoop:
// model per trigger, short calls on Haiku, budget checks, redaction.
import { AppError, type AppClient } from "./apps";
import { budgetStatus, recordUsage } from "./budget";
import type { Emit, Env, Manifest, Passport, Trigger, View } from "./contract";
import { runRulesTurn } from "./agent-rules";
import { isApiError, type Message, type ModelClient } from "./model";
import { buildSystem, buildTools, describeScreen, describeTrigger, type Tool } from "./prompt";
import { openProposals, registerProposals, validateProposals, type ProposalStore } from "./proposals";
import { redact } from "./redact";

export type AppPort = Pick<AppClient, "attention" | "read" | "helpSearch" | "action">;
export type LiveSession = { messages: unknown[]; notes: string[]; store: ProposalStore };

const MAX_CALLS = 8;
const MAX_HISTORY_CHARS = 100_000;
const MAX_RETRIES = 2;
const DEFAULT_ROUTE = "claude-sonnet-5-5";

const isHaiku = (model: string) => model.startsWith("claude-haiku");

export function modelFor(trigger: Trigger["kind"], routes: string): string {
  try {
    const r = JSON.parse(routes)?.[trigger];
    return typeof r === "string" && r ? r : DEFAULT_ROUTE;
  } catch {
    return DEFAULT_ROUTE;
  }
}

export function requestParams(model: string, system: string, tools: Tool[], messages: unknown[]): Record<string, unknown> {
  return {
    model,
    max_tokens: 16000,
    // Haiku 5.5 has no server-side fallback: a refusal there is shown to the user.
    ...(isHaiku(model) ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }),
    output_config: { effort: "medium" },
    cache_control: { type: "ephemeral" },
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    tools,
    messages,
  };
}

/** Holds back the first characters until it is clear the reply is not SILENT. */
function makeTextGate(emit: Emit) {
  let buf = "";
  let decided = false;
  let silent = false;
  let spoken = "";
  const out = (t: string) => {
    spoken += t;
    emit({ type: "text", text: t });
  };
  return {
    push(delta: string) {
      if (decided) return void (silent || out(delta));
      buf += delta;
      const trimmed = buf.trimStart();
      if (trimmed.length >= 6 || !"SILENT".startsWith(trimmed)) {
        decided = true;
        silent = trimmed.startsWith("SILENT");
        if (!silent) out(buf);
      }
    },
    flush() {
      if (!decided && buf.trim() && !"SILENT".startsWith(buf.trim())) out(buf);
    },
    get silent() {
      return silent || (!decided && buf.trim().length > 0 && "SILENT".startsWith(buf.trim()));
    },
    get spoken() {
      return spoken;
    },
  };
}

type ToolUse = { type: "tool_use"; id: string; name: string; input: unknown };

export async function runLiveTurn(ctx: {
  trigger: Trigger;
  passport: Passport;
  manifest: Manifest;
  app: AppPort;
  model: ModelClient;
  env: Env;
  session: LiveSession;
  emit: Emit;
  now: () => number;
  typingMs?: number;
  /** The open screen, as the widget saw it. */
  view?: View;
}): Promise<void> {
  const { trigger, passport: pp, manifest: m, app, env, session, emit } = ctx;
  const model = modelFor(trigger.kind, env.MODEL_ROUTES);
  const short = isHaiku(model);
  const isAdmin = m.admin_roles.includes(pp.role);
  let emitted = false;
  const say: Emit = (e) => {
    if (e.type === "text" || e.type === "proposals") emitted = true;
    emit(e);
  };

  /** Checks the monthly cap; an admin also gets the 80% / 100% alert once. */
  const budgetAllows = async () => {
    const s = await budgetStatus(env, pp.app_id, pp.tenant_id, ctx.now(), { claimAlert: isAdmin });
    if (s.newAlert) emit({ type: "budget", level: s.newAlert, ...(m.budget_upgrade_url ? { upgradeUrl: m.budget_upgrade_url } : {}) });
    return s.allowed;
  };

  let allowed = await budgetAllows();
  if (!allowed) {
    return runRulesTurn({ trigger, userName: pp.name, attention: () => app.attention(), store: session.store, emit, reason: "budget", typingMs: ctx.typingMs, helpUrl: m.help_url });
  }
  emit({ type: "mode", mode: "live" });

  // History is per login, and starts over when it gets too long (dropping only
  // the old part would invalidate the thinking blocks kept in it).
  if (trigger.kind === "login" || JSON.stringify(session.messages).length > MAX_HISTORY_CHARS) {
    session.messages = [];
    if (trigger.kind === "login") session.notes = [];
  }

  const safeTrigger = redactTrigger(trigger);
  // A short call sees no history, only how many items need attention (design 8.2).
  const attentionTotal = short ? await app.attention().then((a) => a.total, () => undefined) : undefined;
  // Older widgets name the screen only at login, in the trigger.
  const view = ctx.view ?? (trigger.kind === "login" ? { page: trigger.page } : undefined);
  const screen = describeScreen(m.pages, view);
  const prompt = describeTrigger(safeTrigger, { userName: pp.name, open: openProposals(session.store), attentionTotal, notes: session.notes, now: new Date(ctx.now()), screen });
  // Short calls run on their own little history; long ones append to the session's.
  const history: unknown[] = short ? [] : session.messages;
  const start = history.length;
  history.push({ role: "user", content: prompt });
  if (!short) session.notes = [];

  const system = buildSystem(m);
  const tools = buildTools(m, { short });
  const shownTitles: string[] = [];
  let spoken = "";

  try {
    let retries = 0;
    for (let call = 0; call < MAX_CALLS; call++) {
      if (!allowed) {
        if (!emitted) {
          return runRulesTurn({ trigger, userName: pp.name, attention: () => app.attention(), store: session.store, emit, reason: "budget", typingMs: ctx.typingMs, helpUrl: m.help_url });
        }
        emit({ type: "notice", text: "今月のAI利用枠を使い切りました（来月1日に戻ります）。" });
        return;
      }
      const gate = makeTextGate(say);
      let message: Message;
      try {
        message = await ctx.model.create(requestParams(model, system, tools, history), (d) => gate.push(d));
        retries = 0;
      } catch (err) {
        // Once text is on screen a retry would print it again: give up instead.
        if (isApiError(err) || gate.spoken || retries++ >= MAX_RETRIES) throw err;
        call--; // a dropped stream: try the same call again
        continue;
      }
      gate.flush();
      spoken += gate.spoken;
      await recordUsage(env, { at: ctx.now(), app_id: pp.app_id, tenant_id: pp.tenant_id, user_id: pp.user_id, trigger: trigger.kind, model: message.model, usage: message.usage });
      allowed = await budgetAllows(); // also raises the alert right after the call that crossed 80% / 100%

      if (message.stop_reason === "refusal") {
        say({ type: "text", text: "すみません、この内容にはお答えできません。" });
        history.length = start; // a refused turn does not shape the next one
        return;
      }
      history.push({ role: "assistant", content: message.content });
      if (message.stop_reason === "pause_turn") continue;

      const uses = message.content.filter((b) => b.type === "tool_use") as unknown as ToolUse[];
      if (!uses.length) {
        if (gate.silent) emit({ type: "silent" });
        return;
      }
      if (message.stop_reason === "max_tokens") throw new Error("tool input was cut off");

      const results = [];
      for (const u of uses) results.push(await runTool(u));
      history.push({ role: "user", content: results });
    }
  } catch (err) {
    history.length = start;
    throw err;
  } finally {
    if (short && (spoken || shownTitles.length)) {
      const said = spoken ? `「${spoken.trim()}」と伝えた` : "";
      const cards = shownTitles.length ? `提案: ${shownTitles.join("、")}` : "";
      session.notes.push(`${describeShort(safeTrigger)}: ${[said, cards].filter(Boolean).join("。")}`);
    }
  }

  async function runTool(u: ToolUse) {
    const result = (content: string, is_error = false) => ({ type: "tool_result", tool_use_id: u.id, content: redact(content), ...(is_error ? { is_error: true } : {}) });
    try {
      if (u.name === "propose_actions") {
        const v = validateProposals(u.input, m);
        if (!v.ok) return result(v.errors.join("\n"), true);
        const cards = registerProposals(session.store, v.proposals, ctx.now());
        shownTitles.push(...cards.map((c) => c.title));
        say({ type: "proposals", proposals: cards });
        return result(`提案カードを表示しました（${cards.map((c) => c.title).join("、")}）。ユーザーの選択を待っています。`);
      }
      emit({ type: "status", text: "確認しています…" });
      if (u.name === "get_attention") return result(JSON.stringify(await app.attention()));
      if (u.name === "search_help") {
        const q = (u.input as { q?: unknown })?.q;
        if (typeof q !== "string" || !q.trim()) return result("q（検索する語）が必要です。", true);
        return result(JSON.stringify(await app.helpSearch(q)));
      }
      if (m.reads.some((r) => r.name === u.name)) return result(JSON.stringify(await app.read(u.name, u.input ?? {})));
      return result(`不明なツール: ${u.name}`, true);
    } catch (e) {
      return result(String((e as Error).message ?? e), true);
    }
  }
}

function describeShort(t: Trigger): string {
  if (t.kind === "external_event") return `出来事「${t.text}」`;
  if (t.kind === "action_result") return `「${t.proposalTitle}」で「${t.optionLabel}」の結果`;
  return t.kind;
}

/** Text that comes from the browser or the app is masked before the model or the room sees it. */
function redactTrigger(t: Trigger): Trigger {
  if (t.kind === "user_message" || t.kind === "external_event") return { ...t, text: redact(t.text) };
  if (t.kind === "action_result") return { ...t, proposalTitle: redact(t.proposalTitle), optionLabel: redact(t.optionLabel), result: redact(t.result) };
  return t;
}

/**
 * The live turn with its fallbacks: an app that cannot be reached is said so; an AI
 * failure before anything was shown hands over to the rules; after something was
 * shown it only ends the turn (no second greeting, no second set of cards).
 */
export async function runLiveWithFallback(
  ctx: Omit<Parameters<typeof runLiveTurn>[0], "manifest"> & { manifest: () => Promise<Manifest>; rules: () => Promise<void> },
): Promise<void> {
  let manifest: Manifest;
  try {
    manifest = await ctx.manifest();
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    console.error("[live] manifest", e.status, e.message);
    ctx.emit({ type: "notice", text: "アプリに接続できなかったため、いまは応答できません。少し待ってからもう一度お試しください。" });
    return;
  }
  let shown = false;
  const emit: Emit = (e) => {
    if (e.type === "text" || e.type === "proposals") shown = true;
    ctx.emit(e);
  };
  try {
    await runLiveTurn({ ...ctx, manifest, emit });
  } catch (e) {
    console.error("[live]", e);
    if (shown) {
      ctx.emit({ type: "notice", text: "AIとの接続が途中で切れました。もう一度お試しください。" });
      return;
    }
    ctx.emit({ type: "notice", text: "AIに接続できなかったため、簡易モードで応答しています。" });
    await ctx.rules();
  }
}
