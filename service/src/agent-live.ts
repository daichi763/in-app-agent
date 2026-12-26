// One trigger handled by the model: tools to look things up, propose_actions for
// cards, a short reply (or SILENT). Changes from the prototype's liveLoop:
// model per trigger, short calls on Haiku, budget checks, redaction.
import { AppError, type AppClient } from "./apps";
import { recordUsage } from "./budget";
import { accountStatus, claimCreditAlert, type CreditAlert } from "./credits";
import type { AgentEvent, Emit, Env, Manifest, Passport, Trigger, View } from "./contract";
import { runRulesTurn, STOPPED_NOTICE } from "./agent-rules";
import type { Driver, Step, ToolResult, ToolUse } from "./drivers";
import { modelInfo, type Provider } from "./models";
import { buildSystem, buildTools, describeScreen, describeTrigger } from "./prompt";
import { EMPTY_GUIDES, findPlaces, guideForAction, toClientGuide, type ClientGuide, type GuideSet } from "./guides";
import { registerProposals, validateProposals, visibleProposals, withoutSetAside, type ProposalStore } from "./proposals";
import { validateReplies } from "./replies";
import { makeWish, toClientWish } from "./requests";
import { makePlan } from "./runs";
import { redact } from "./redact";

export type AppPort = Pick<AppClient, "attention" | "read" | "helpSearch" | "action">;
/** `provider` names whose items `messages` holds: the history cannot cross providers. */
export type LiveSession = { messages: unknown[]; notes: string[]; store: ProposalStore; provider?: Provider };

const MAX_CALLS = 8;
const MAX_HISTORY_CHARS = 100_000;
const MAX_RETRIES = 2;
const DEFAULT_ROUTE = "claude-sonnet-5-5";
/** Alerts about buying credits link to the app's billing page; the cap ones do not. */
const BUY_ALERTS: ReadonlySet<CreditAlert> = new Set(["allowance_80", "allowance_100", "no_credits"]);
/** Once one of these is on screen, the turn is not answered a second time by the rules. */
const ON_SCREEN: ReadonlySet<AgentEvent["type"]> = new Set(["text", "proposals", "guide", "plan", "wish"]);

export { requestParams } from "./drivers";

export function modelFor(trigger: Trigger["kind"], routes: string): string {
  try {
    const r = JSON.parse(routes)?.[trigger];
    return typeof r === "string" && r ? r : DEFAULT_ROUTE;
  } catch {
    return DEFAULT_ROUTE;
  }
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

export async function runLiveTurn(ctx: {
  trigger: Trigger;
  passport: Passport;
  manifest: Manifest;
  app: AppPort;
  /** The provider's way of calling a model. */
  driver: Driver;
  /** Model per trigger, as JSON; the env default when not given. */
  routes?: string;
  env: Env;
  session: LiveSession;
  emit: Emit;
  now: () => number;
  typingMs?: number;
  /** The open screen, as the widget saw it. */
  view?: View;
  /** Guides this user may be offered (none when not given). */
  guides?: GuideSet;
}): Promise<void> {
  const { trigger, passport: pp, manifest: m, app, env, session, emit } = ctx;
  const driver = ctx.driver;
  const model = modelFor(trigger.kind, ctx.routes ?? env.MODEL_ROUTES);
  const short = modelInfo(model)?.short ?? false;
  const isAdmin = m.admin_roles.includes(pp.role);
  let emitted = false;
  const guides = ctx.guides ?? EMPTY_GUIDES;
  const say: Emit = (e) => {
    if (ON_SCREEN.has(e.type)) emitted = true;
    emit(e);
  };

  /** Why the credits stop the AI, or null while it may run. An admin also gets each alert once a month. */
  const creditsStop = async (): Promise<"no_credits" | "cap" | null> => {
    const s = await accountStatus(env, pp.app_id, pp.tenant_id, ctx.now());
    const alert = isAdmin ? await claimCreditAlert(env, s, ctx.now()) : null;
    if (alert) emit({ type: "budget", kind: alert, ...(m.budget_upgrade_url && BUY_ALERTS.has(alert) ? { upgradeUrl: m.budget_upgrade_url } : {}) });
    return s.state === "stopped_cap" ? "cap" : s.state === "stopped_no_credits" ? "no_credits" : null;
  };

  let stop = await creditsStop();
  if (stop) {
    return runRulesTurn({ trigger, userName: pp.name, attention: () => app.attention(), store: session.store, emit, reason: stop, typingMs: ctx.typingMs, helpUrl: m.help_url, guides: async () => ({ set: guides, manifest: m }) });
  }
  emit({ type: "mode", mode: "live" });

  // History is per login, and starts over when it gets too long (dropping only
  // the old part would invalidate the thinking blocks kept in it).
  // One provider cannot read the other's items, so a switch starts the history over too.
  // Histories from before the provider was recorded are all Anthropic's. Short calls do not use it.
  const switched = !short && (session.provider ?? "anthropic") !== driver.provider;
  if (trigger.kind === "login" || switched || JSON.stringify(session.messages).length > MAX_HISTORY_CHARS) {
    session.messages = [];
    if (trigger.kind === "login") session.notes = [];
  }

  const safeTrigger = redactTrigger(trigger);
  // A short call sees no history, only how many items need attention (design 8.2).
  // What the user set aside (後で / 断る) is not shown to the model at all.
  const attention = async () => withoutSetAside(session.store, await app.attention(), ctx.now());
  const attentionTotal = short ? await attention().then((a) => a.total, () => undefined) : undefined;
  // Older widgets name the screen only at login, in the trigger.
  const view = ctx.view ?? (trigger.kind === "login" ? { page: trigger.page } : undefined);
  const screen = describeScreen(m.pages, view);
  const prompt = describeTrigger(safeTrigger, { userName: pp.name, open: visibleProposals(session.store, ctx.now()), attentionTotal, notes: session.notes, now: new Date(ctx.now()), screen });
  // Short calls run on their own little history; long ones append to the session's.
  const history: unknown[] = short ? [] : session.messages;
  const start = history.length;
  history.push(driver.userItem(prompt));
  if (!short) {
    session.notes = [];
    session.provider = driver.provider;
  }

  const system = buildSystem(m, guides);
  const tools = buildTools(m, { short, guides });
  const shownTitles: string[] = [];
  let spoken = "";

  try {
    let retries = 0;
    for (let call = 0; call < MAX_CALLS; call++) {
      if (stop) {
        if (!emitted) {
          return runRulesTurn({ trigger, userName: pp.name, attention: () => app.attention(), store: session.store, emit, reason: stop, typingMs: ctx.typingMs, helpUrl: m.help_url, guides: async () => ({ set: guides, manifest: m }) });
        }
        emit({ type: "notice", text: STOPPED_NOTICE[stop] });
        return;
      }
      const gate = makeTextGate(say);
      let step: Step;
      try {
        step = await driver.call(model, system, tools, history, (d) => gate.push(d));
        retries = 0;
      } catch (err) {
        // Once text is on screen a retry would print it again: give up instead.
        if (driver.isApiError(err) || gate.spoken || retries++ >= MAX_RETRIES) throw err;
        call--; // a dropped stream: try the same call again
        continue;
      }
      gate.flush();
      spoken += gate.spoken;
      await recordUsage(env, { at: ctx.now(), app_id: pp.app_id, tenant_id: pp.tenant_id, user_id: pp.user_id, trigger: trigger.kind, model: step.model, usage: step.usage });
      stop = await creditsStop(); // also raises the alert right after the call that crossed a line

      if (step.stop === "refusal") {
        say({ type: "text", text: "すみません、この内容にはお答えできません。" });
        history.length = start; // a refused turn does not shape the next one
        return;
      }
      history.push(...step.assistant);
      if (step.stop === "pause") continue;

      const uses = step.toolUses;
      if (!uses.length) {
        if (gate.silent) emit({ type: "silent" });
        return;
      }
      if (step.stop === "max_tokens") throw new Error("tool input was cut off");

      const results = [];
      for (const u of uses) results.push(await runTool(u));
      history.push(...driver.toolResults(results));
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

  async function runTool(u: ToolUse): Promise<ToolResult> {
    const result = (content: string, isError = false): ToolResult => ({ id: u.id, content: redact(content), isError });
    if (u.badInput) return result("引数を JSON として読めませんでした。形を直してもう一度呼んでください。", true);
    try {
      if (u.name === "propose_actions") {
        const v = validateProposals(u.input, m);
        if (!v.ok) return result(v.errors.join("\n"), true);
        // What the user asks for themselves may bring back a card they closed earlier in this login.
        const { cards, skipped } = registerProposals(session.store, v.proposals, ctx.now(), {
          allowClosed: trigger.kind === "user_message",
          guideFor: (a) => guideForAction(guides, a)?.id,
        });
        const dup = skipped.join("、");
        if (!cards.length) return result(`（${dup}）はすでに出ています。重ねて出さないでください。`);
        shownTitles.push(...cards.map((c) => c.title));
        say({ type: "proposals", proposals: cards });
        const also = skipped.length ? `（${dup}）はすでに出ているので、重ねて出していません。` : "";
        return result(`提案カードを表示しました（${cards.map((c) => c.title).join("、")}）。${also}ユーザーの選択を待っています。`);
      }
      if (u.name === "suggest_replies" && !short) {
        const v = validateReplies(u.input);
        if (!v.ok) return result(v.error, true);
        say({ type: "replies", replies: v.replies.map((r) => redact(r)) });
        return result(`答えの候補を表示しました（${v.replies.join("、")}）。ユーザーの返事を待っています。`);
      }
      if (u.name === "propose_run" && !short) {
        const p = makePlan(session.store, guides, m, u.input, ctx.now());
        if (!p.ok) return result(p.error, true);
        say({ type: "plan", plan: p.card });
        const labels = p.plan.user_fills.map((n) => `「${guides.runs!.get(p.plan.guide_id)!.params.find((x) => x.name === n)!.label}」`);
        return result(`計画カードを表示しました（${p.plan.title}）。まだ何も実行していません。${labels.length ? `${labels.join("")}は利用者が画面で入れます。` : ""}ユーザーの選択を待っています。`);
      }
      if (u.name === "propose_request" && !short) {
        const w = makeWish(session.store, u.input, ctx.now());
        if (!w.ok) return result(w.error, true);
        say({ type: "wish", wish: toClientWish(w.wish) });
        return result("要望のカードを表示しました。ユーザーの選択を待っています。");
      }
      if (u.name === "start_guide" || u.name === "point_at" || u.name === "find_place") return guideTool(u, result);
      emit({ type: "status", text: "確認しています…" });
      if (u.name === "get_attention") return result(JSON.stringify(await attention()));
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

  /** The guide tools only reach the offered guides; they change no data and call no app. */
  function guideTool(u: ToolUse, result: (content: string, isError?: boolean) => ToolResult): ToolResult {
    const input = (u.input ?? {}) as Record<string, unknown>;
    if (short || !guides.guides.length) return result(`不明なツール: ${u.name}`, true);
    if (u.name === "start_guide") {
      const g = guides.guides.find((x) => x.id === input.guide_id);
      if (!g) return result("guide_id は一覧にある手順の id にしてください。", true);
      say({ type: "guide", guide: toClientGuide(g, guides, m, { asked: true }) });
      return result(`案内を始めました（${g.title}）。手順は画面の上で進むので、続けて説明しないでください。`);
    }
    if (u.name === "find_place") {
      if (typeof input.query !== "string" || !input.query.trim()) return result("query（探す語）が必要です。", true);
      const found = findPlaces(input.query, guides, m);
      return result(found.length ? JSON.stringify(found) : "見つかりませんでした。");
    }
    const t = typeof input.target_id === "string" ? guides.targets.get(input.target_id) : undefined;
    if (!t) return result("target_id は案内できる場所の id にしてください。", true);
    if (input.say !== undefined && (typeof input.say !== "string" || !input.say.trim() || input.say.length > 60)) return result("say は60文字までの文にしてください。", true);
    const p = m.pages.find((x) => x.id === t.page);
    if (!p) return result("この場所の画面はいま使えません。", true);
    const guide: ClientGuide = {
      id: "",
      title: t.label,
      point: true,
      steps: [{
        page: p.path === undefined ? { id: p.id, name: p.name } : { id: p.id, name: p.name, path: p.path },
        target: { id: t.id, label: t.label, kind: t.kind, locator: t.locator },
        say: (input.say as string | undefined) ?? t.label,
        advance: "next",
      }],
    };
    say({ type: "guide", guide });
    return result(`${t.label}を指しました。`);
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
  ctx: Omit<Parameters<typeof runLiveTurn>[0], "manifest" | "guides"> & {
    manifest: () => Promise<Manifest>;
    rules: () => Promise<void>;
    /** Guides for this manifest; none when they cannot be read. */
    guides?: (m: Manifest) => Promise<GuideSet>;
  },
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
  let guides = EMPTY_GUIDES;
  if (ctx.guides) {
    try {
      guides = await ctx.guides(manifest);
    } catch (e) {
      console.error("[live] guides", e);
    }
  }
  let shown = false;
  const emit: Emit = (e) => {
    if (ON_SCREEN.has(e.type)) shown = true;
    ctx.emit(e);
  };
  try {
    await runLiveTurn({ ...ctx, manifest, emit, guides });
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
